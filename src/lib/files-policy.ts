/**
 * The file-serving deny policy: the built-in floor, the project's additions
 * (`files.deny_globs`, `files.allow_overrides`), and the matcher.
 *
 * Both the dashboard's file viewer (which enforces it) and `files url` (which
 * refuses to mint a link the viewer would reject) import this module, so the
 * two cannot disagree.
 */

import { readFileSync, statSync } from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Deny glob matcher
// ---------------------------------------------------------------------------
//
// Narrow, hand-rolled glob dialect: every pattern is `**/`-anchored and the
// segment pattern supports only `*` and one level of `{a,b}` alternation.
// Matching is case-insensitive with trailing dots/spaces stripped per segment
// (Windows-style smuggling), `{ dot: true }` semantics (dotfiles match `*`).
//
// DELIBERATE WIDENING over minimatch: `**/X` matches when ANY segment matches
// X (minimatch: last segment only). This is strictly more denials, never fewer:
// a directory literally named `.env/` or `secrets.json/` has its contents
// denied too. Allow-overrides match the LAST segment only (rescue is narrow
// where deny is wide; fail-closed in both directions).

export interface CompiledGlob {
  source: string;
  // "any" = any segment may match (from a `**/X` pattern); "non-last" = any
  // segment except the final one (from a `**/X/**` pattern).
  scope: "any" | "non-last";
  re: RegExp;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Compile one segment pattern (`*` wildcards + `{a,b}` alternation) to a
 * case-insensitive anchored RegExp. Throws on unsupported syntax. */
function compileSegment(seg: string): RegExp {
  if (seg.length === 0) throw new Error("empty segment");
  let out = "";
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i];
    if (ch === "*") {
      out += "[^/]*";
      i++;
    } else if (ch === "{") {
      const close = seg.indexOf("}", i);
      if (close < 0) throw new Error(`unclosed brace in segment: ${seg}`);
      const body = seg.slice(i + 1, close);
      if (body.includes("{")) throw new Error(`nested braces unsupported: ${seg}`);
      const alts = body.split(",").map((a) => {
        if (a.includes("*")) throw new Error(`wildcards inside braces unsupported: ${seg}`);
        return escapeRegex(a);
      });
      out += `(?:${alts.join("|")})`;
      i = close + 1;
    } else if (ch === "}" || ch === "[" || ch === "]" || ch === "?" || ch === "/") {
      // `?` single-char and `[...]` classes are NOT part of this dialect:
      // reject rather than silently treating them as literals a config author
      // believed were wildcards.
      throw new Error(`unsupported glob syntax '${ch}' in segment: ${seg}`);
    } else {
      out += escapeRegex(ch);
      i++;
    }
  }
  return new RegExp(`^${out}$`, "i");
}

// Compile a `**/`-anchored deny/override glob. Accepted shapes (only):
// `**/SEG` and `**/SEG/**`. Throws on anything else; the caller decides
// whether a compile failure is fatal (deny patterns) or droppable (overrides).
export function compileGlob(pattern: string): CompiledGlob {
  if (!pattern.startsWith("**/")) {
    throw new Error(`pattern must be \`**/\`-anchored: ${pattern}`);
  }
  const rest = pattern.slice(3);
  if (rest.endsWith("/**")) {
    const seg = rest.slice(0, -3);
    if (seg.includes("/")) throw new Error(`only **/SEG and **/SEG/** supported: ${pattern}`);
    return { source: pattern, scope: "non-last", re: compileSegment(seg) };
  }
  if (rest.includes("/")) throw new Error(`only **/SEG and **/SEG/** supported: ${pattern}`);
  return { source: pattern, scope: "any", re: compileSegment(rest) };
}

/** Normalize relPath segments for deny matching: strip trailing dots/spaces
 * (Windows-style equivalence smuggling); case-folding lives in the regex. */
function matchSegments(relPath: string): string[] {
  return relPath.split("/").map((s) => s.replace(/[. ]+$/, ""));
}

function globMatches(g: CompiledGlob, segments: string[]): boolean {
  const limit = g.scope === "non-last" ? segments.length - 1 : segments.length;
  for (let i = 0; i < limit; i++) {
    if (g.re.test(segments[i])) return true;
  }
  return false;
}

/** Overrides rescue narrowly: the LAST segment only. */
function overrideMatches(g: CompiledGlob, segments: string[]): boolean {
  if (g.scope !== "any") return false;
  return segments.length > 0 && g.re.test(segments[segments.length - 1]);
}

// ---------------------------------------------------------------------------
// The denylist floor: baked-in, non-removable. Host config
// (`files.deny_globs`) is ADDITIVE ONLY; it can extend this floor, never
// shrink it. Tiering: hard = secret families, never overridable; soft =
// deliberately over-broad nets, rescuable via allow-overrides.
// ---------------------------------------------------------------------------

const HARD_DENY_PATTERNS: readonly string[] = [
  "**/.credentials",
  "**/.credentials/**",
  "**/*.{pem,key,ppk,p8,p12,pfx,crt,cer,jks,keystore,kdbx,asc,gpg}",
  "**/id_rsa*",
  "**/id_ed25519*",
  "**/id_ecdsa*",
  "**/*service-account*.json",
  "**/gcp-sa-key.json",
  "**/*-token.json",
  "**/*oauth*client*.json",
  "**/client_secret*.json",
  "**/.git-credentials",
  "**/.git",
  "**/.git/**",
  "**/.npmrc",
  "**/.netrc",
  "**/.pgpass",
  "**/.htpasswd",
  "**/.aws/**",
  "**/.ssh/**",
  "**/.gnupg/**",
  "**/*.tfstate*",
];

const SOFT_DENY_PATTERNS: readonly string[] = [
  "**/.env",
  "**/.env.*",
  "**/*.env",
  "**/*secret*.json",
  "**/node_modules/**",
];

/** Shipped allow-overrides: readmit public scaffolding caught by the soft
 * `.env` nets. Host config (`files.allow_overrides`) extends this list, but an
 * override is consulted ONLY when every matching deny is soft-tier. */
const FLOOR_ALLOW_OVERRIDES: readonly string[] = [
  "**/.env.example",
  "**/.env.sample",
  "**/.env.template",
];

/** Representative paths for each hard family. A config allow-override that
 * matches ANY of these is loudly dropped at config load; glob-vs-glob
 * intersection is undecidable, so this canary check is best-effort and the
 * runtime tiering above is the real enforcement (council round 3). */
const HARD_FAMILY_CANARIES: readonly string[] = [
  "x/.credentials/acme.env",
  "x/.credentials",
  "x/server.pem",
  "x/private.key",
  "x/.ssh/id_rsa",
  "x/id_rsa",
  "x/id_ed25519",
  "x/.aws/credentials",
  "x/.gnupg/secring.gpg",
  "x/gcp-sa-key.json",
  "x/my-service-account.json",
  "x/refresh-token.json",
  "x/oauth_client_secret.json",
  "x/client_secret_123.apps.googleusercontent.com.json",
  "x/.git/config",
  "x/.git",
  "x/.git-credentials",
  "x/.npmrc",
  "x/.netrc",
  "x/.pgpass",
  "x/.htpasswd",
  "x/prod.tfstate",
  "x/keys.keystore",
];

const compiledHardFloor = HARD_DENY_PATTERNS.map(compileGlob);
const compiledSoftFloor = SOFT_DENY_PATTERNS.map(compileGlob);
const compiledFloorOverrides = FLOOR_ALLOW_OVERRIDES.map(compileGlob);

// ---------------------------------------------------------------------------
// Host config (`.harnery/config.jsonc` → `files` section)
// ---------------------------------------------------------------------------

export interface FilesConfig {
  /** Additive deny patterns from host config (all treated as HARD, since an
   * operator-added deny is an explicit decision, not an over-broad net). */
  extraDeny: CompiledGlob[];
  /** Additive allow-overrides from host config (soft-tier rescues only). */
  extraOverrides: CompiledGlob[];
  /** Overrides dropped at load (named a hard family / failed to compile). */
  droppedOverrides: { pattern: string; reason: string }[];
}

export class FilesConfigError extends Error {}

/** Strip // and /* *​/ comments from JSONC without corrupting string bodies. */
export function stripJsonComments(input: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < input.length) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < input.length) {
        out += input[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Parse the `files` section out of `<root>/.harnery/config.jsonc`.
 *
 * Failure semantics are asymmetric on purpose:
 *  - missing file → floor defaults (fine);
 *  - unparseable file, or a DENY pattern that fails to compile → throws
 *    FilesConfigError. Dropping an operator's deny would be fail-OPEN for
 *    whatever it was meant to deny, so the whole resolver refuses to serve
 *    until the config is fixed;
 *  - an OVERRIDE that fails to compile or names a hard family → dropped
 *    (fail-closed: the deny stands) and recorded in droppedOverrides.
 */
export function loadFilesConfig(root: string): FilesConfig {
  const cfg: FilesConfig = { extraDeny: [], extraOverrides: [], droppedOverrides: [] };
  const p = path.join(root, ".harnery", "config.jsonc");
  let raw: string;
  try {
    raw = readFileSync(p, "utf-8");
  } catch {
    return cfg; // no config file → floor defaults
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(raw));
  } catch (err) {
    throw new FilesConfigError(`config.jsonc is unparseable: ${(err as Error).message}`);
  }
  const files = (parsed as { files?: Record<string, unknown> } | null)?.files;
  if (!files || typeof files !== "object") return cfg;

  const denyRaw = files.deny_globs;
  if (denyRaw !== undefined) {
    if (!Array.isArray(denyRaw) || denyRaw.some((d) => typeof d !== "string")) {
      throw new FilesConfigError("files.deny_globs must be an array of strings");
    }
    for (const d of denyRaw as string[]) {
      try {
        cfg.extraDeny.push(compileGlob(d));
      } catch (err) {
        // A deny that doesn't compile is fail-open if dropped, so refuse to serve.
        throw new FilesConfigError(`files.deny_globs entry invalid: ${(err as Error).message}`);
      }
    }
  }

  const overridesRaw = files.allow_overrides;
  if (overridesRaw !== undefined) {
    if (!Array.isArray(overridesRaw) || overridesRaw.some((d) => typeof d !== "string")) {
      throw new FilesConfigError("files.allow_overrides must be an array of strings");
    }
    for (const o of overridesRaw as string[]) {
      let compiled: CompiledGlob;
      try {
        compiled = compileGlob(o);
      } catch (err) {
        cfg.droppedOverrides.push({ pattern: o, reason: (err as Error).message });
        continue;
      }
      // Intent detection is deliberately WIDE (deny-style matching): an
      // override like `**/.credentials/**` or an over-broad `**/*.json` must
      // be caught here even though runtime override matching is last-segment
      // narrow: the runtime tiering is the real enforcement, this check is
      // the loud early warning (council round 3).
      const hitCanary = HARD_FAMILY_CANARIES.find((c) => globMatches(compiled, matchSegments(c)));
      if (hitCanary) {
        cfg.droppedOverrides.push({
          pattern: o,
          reason: `names a hard secret family (matches canary ${hitCanary}); hard denies are never overridable`,
        });
        continue;
      }
      cfg.extraOverrides.push(compiled);
    }
  }
  for (const d of cfg.droppedOverrides) {
    console.error(`[files] DROPPED allow-override "${d.pattern}": ${d.reason}`);
  }
  return cfg;
}

/** Recheck file identity and version before reusing parsed policy. Editors can
 * preserve modification times or replace a config file within one clock tick. */
let configCache: { root: string; identity: string; cfg: FilesConfig } | null = null;

/** `loadFilesConfig` behind an identity-checked cache (exported for file-tree). */
export function filesConfig(root: string): FilesConfig {
  const p = path.join(root, ".harnery", "config.jsonc");
  let identity = "missing";
  try {
    const stat = statSync(p);
    identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    // A missing config uses the default policy.
  }
  if (configCache && configCache.root === root && configCache.identity === identity) {
    return configCache.cfg;
  }
  const cfg = loadFilesConfig(root); // may throw FilesConfigError; callers map to config_error
  configCache = { root, identity, cfg };
  return cfg;
}

/** Forget the cached policy (tests only). */
export function resetFilesConfigCache(): void {
  configCache = null;
}

// ---------------------------------------------------------------------------
// Deny evaluation
// ---------------------------------------------------------------------------

export type DenyVerdict =
  | { denied: false }
  | { denied: true; pattern: string; tier: "hard" | "soft" };

/** Exported for the test matrix + fuzz invariants; production callers go
 * through resolveFile only. */
export function evaluateDeny(relPath: string, cfg: FilesConfig): DenyVerdict {
  const segments = matchSegments(relPath);
  // Derivatives must go through the thumbnail endpoint's source-policy check.
  // Raw cache URLs would otherwise survive a later deny on the original file.
  const normalized = `/${segments.map((segment) => segment.toLowerCase()).join("/")}/`;
  if (normalized.includes("/.harnery/cache/file-thumbnails/"))
    return { denied: true, pattern: ".harnery/cache/file-thumbnails", tier: "hard" };
  // Hard tier first, never overridable.
  for (const g of compiledHardFloor) {
    if (globMatches(g, segments)) return { denied: true, pattern: g.source, tier: "hard" };
  }
  // Operator-added denies are explicit decisions → hard.
  for (const g of cfg.extraDeny) {
    if (globMatches(g, segments)) return { denied: true, pattern: g.source, tier: "hard" };
  }
  // Soft tier, rescuable by allow-overrides.
  for (const g of compiledSoftFloor) {
    if (globMatches(g, segments)) {
      for (const o of [...compiledFloorOverrides, ...cfg.extraOverrides]) {
        if (overrideMatches(o, segments)) return { denied: false };
      }
      return { denied: true, pattern: g.source, tier: "soft" };
    }
  }
  return { denied: false };
}
