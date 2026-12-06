/**
 * Path rules for the live repo-changes feed (`/changes`).
 *
 * The feed shows file contents, so these rules are the privacy boundary: a
 * path that matches `isSecretPath` is never read, diffed, or streamed, even
 * when Git tracks it. `isNoisePath` drops build output and tool state that
 * would flood the feed without telling the operator anything.
 */

/** Directory names never watched or reported, at any depth. */
const SKIPPED_DIR_NAMES = new Set([
  ".git",
  ".harnery",
  ".cache",
  ".next",
  ".next-staging",
  ".turbo",
  ".venv",
  "__pycache__",
  "node_modules",
  "dist",
  "build",
  "coverage",
]);

/** Directory names whose contents are secrets. */
const SECRET_DIR_NAMES = new Set([".credentials", ".secrets", ".ssh", ".gnupg", ".aws"]);

const SECRET_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env$/i,
  /^\.env\..+$/i,
  /\.env$/i,
  /^\.envrc$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ovpn)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.?netrc$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^credentials(\.json)?$/i,
  /^service[-_]?account.*\.json$/i,
  /secret/i,
];

/** Largest file the feed will read and diff. */
export const MAX_FILE_BYTES = 1_000_000;

function segments(relPath: string): string[] {
  return relPath.split("/").filter((part) => part.length > 0);
}

/** True when the path (relative to the project root) may hold a secret. */
export function isSecretPath(relPath: string): boolean {
  const parts = segments(relPath);
  if (parts.length === 0) return false;
  if (parts.some((part) => SECRET_DIR_NAMES.has(part))) return true;
  const base = parts[parts.length - 1];
  return SECRET_BASENAME_PATTERNS.some((pattern) => pattern.test(base));
}

/** True when a directory name is skipped wherever it appears. */
export function isSkippedDirName(name: string): boolean {
  return SKIPPED_DIR_NAMES.has(name) || SECRET_DIR_NAMES.has(name);
}

/** True when any directory segment of the path is skipped. */
export function isNoisePath(relPath: string): boolean {
  const parts = segments(relPath);
  return parts.slice(0, -1).some((part) => SKIPPED_DIR_NAMES.has(part));
}

/** True when the feed must not report this path at all. */
export function isExcludedPath(relPath: string): boolean {
  return isSecretPath(relPath) || isNoisePath(relPath);
}

/**
 * Normalize a client-supplied path to a clean project-relative path, or null
 * when it escapes the root or is malformed.
 */
export function normalizeRelPath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (trimmed === "" || trimmed.startsWith("/") || trimmed.includes("\0")) return null;
  const parts = segments(trimmed);
  if (parts.length === 0 || parts.some((part) => part === ".." || part === ".")) return null;
  return parts.join("/");
}

/** True when the bytes look like a binary file (NUL in the first 8 KB). */
export function looksBinary(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, 8192);
  for (let i = 0; i < end; i += 1) if (bytes[i] === 0) return true;
  return false;
}
