import { basename, type Token, tokenize } from "./shell-tokens.ts";

/**
 * Find Git invocations at command positions in an agent's shell command, for
 * the PreToolUse guards that deny one Git subcommand. Reads command positions
 * only (so quoted examples and other tools pass), skips Git's global options,
 * and looks inside `bash -c '...'`.
 */

const SEPARATORS = new Set([";", "|", "||", "&", "&&", "(", ")", "{", "}"]);
const KEYWORDS = new Set(["do", "if", "then", "elif", "else", "!", "while", "until", "time"]);
const WRAPPERS = new Set(["command", "exec", "builtin", "nohup", "sudo", "doas", "env", "nice"]);
// Git global options that consume the following token as their value.
const GIT_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
]);

/** The subcommand and its arguments, up to the end of the simple command. */
function gitArguments(args: Token[]): string[] {
  const out: string[] = [];
  for (let j = 0; j < args.length; j++) {
    const arg = args[j]!;
    if (arg.operator) break;
    if (out.length === 0 && arg.value.startsWith("-")) {
      if (GIT_VALUE_OPTIONS.has(arg.value)) j++;
      continue;
    }
    out.push(arg.value);
  }
  return out;
}

/**
 * Whether any Git command in `source` satisfies `matches`, which receives the
 * subcommand followed by its arguments (`git-foo a` arrives as `["foo", "a"]`).
 * An unquoted `override` token anywhere in the command turns the check off.
 */
export function invokesGit(
  source: string,
  override: string,
  matches: (args: string[]) => boolean,
  depth = 0,
): boolean {
  if (depth > 8) return false;
  const tokens = tokenize(source);
  if (tokens.some((t) => !t.quoted && t.value === override)) return false;
  let start = true;
  let afterWrapper = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.operator) {
      if (SEPARATORS.has(token.value)) {
        start = true;
        afterWrapper = false;
      }
      continue;
    }
    if (!start) continue;
    if (!token.quoted) {
      if (KEYWORDS.has(token.value)) continue;
      if (/^[A-Za-z_][A-Za-z_0-9]*=/.test(token.value)) continue;
      if (afterWrapper && token.value.startsWith("-")) continue;
    }
    const name = basename(token.value);
    if (WRAPPERS.has(name)) {
      afterWrapper = true;
      continue;
    }
    start = false;
    afterWrapper = false;
    if (token.quoted) continue;
    // Slice only for Git commands: this runs on every agent shell command.
    if (name === "git" && matches(gitArguments(tokens.slice(i + 1)))) return true;
    if (name.startsWith("git-")) {
      const rest = tokens.slice(i + 1);
      const end = rest.findIndex((t) => t.operator);
      const args = (end === -1 ? rest : rest.slice(0, end)).map((t) => t.value);
      if (matches([name.slice("git-".length), ...args])) return true;
    }
    if (["bash", "sh", "dash", "zsh", "ksh"].includes(name)) {
      for (let j = i + 1; j < tokens.length && !tokens[j]!.operator; j++) {
        if (/^-[a-z]*c[a-z]*$/.test(tokens[j]!.value)) {
          const script = tokens[j + 1];
          if (script && !script.operator && invokesGit(script.value, override, matches, depth + 1))
            return true;
          break;
        }
      }
    }
  }
  return false;
}
