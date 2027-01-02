/**
 * Admission guard for heavy shell checks. A whole-project typecheck, a full
 * test suite, or a production build can each take gigabytes of memory, and
 * several agents starting them at once on one machine can exhaust it. Asking
 * agents in prose to wrap those commands in `admission run` does not work: the
 * rule has to be read and remembered on every call. This guard rewrites the
 * agent's shell command at PreToolUse instead, so each heavy check waits for a
 * slot on a machine-wide admission resource.
 *
 * Enabled only when the project config names a resource for heavy checks
 * (`admission.guard.resource`) or programs (`admission.guard.programs`). It finds each simple command that is a heavy
 * check and inserts `<bin> admission run --resource <name> --label 'agent:
 * ...' --` in front of it, after any leading VAR=value assignments. The rest
 * of the command (cd, pipes, redirects, && chains) is left byte for byte.
 * Heavy means:
 *   - tsc, however launched (tsc, npx/bunx/bun x/pnpm exec/yarn tsc,
 *     node_modules/.bin/tsc, node .../typescript/bin/tsc)
 *   - next build
 *   - bun test with no file or directory named (a full suite)
 *   - the package scripts test / test:* (with no further positional
 *     argument), build, typecheck, type-check, typecheck:*, check-types, tsc,
 *     run through bun run, npm, pnpm, or yarn
 *   - bash/sh -c '<script>' whose script contains one of the above
 * Watch modes, --help/--version, and named-file test runs are left alone.
 *
 * A configured program is matched by the file name of the executable, also
 * through a variable set earlier in the same command (`B=/opt/x/tool; "$B" -b`).
 * It runs as a durable job (`admission run --durable`), because such a program
 * runs for minutes and a shell time limit would otherwise stop it. A program
 * that reads the shell's own input keeps the plain form: a durable job has none.
 *
 * Passes through untouched: non-shell tools; a command that already runs
 * `admission run` or `heavy-slot`; HARNERY_ADMISSION_SKIP=1 in the command or
 * the hook's environment; HARNERY_ADMISSION_HELD in the hook's environment
 * (the session already holds a slot); text inside quotes, heredocs, and
 * comments. Any parse failure means no rewrite.
 */

import type { AdmissionGuardProgram } from "../config.ts";

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
const RESERVED = new Set([
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
  "{",
  "}",
  "fi",
  "done",
  "esac",
]);
const SEPARATORS = new Set([";", "&&", "||", "|", "|&", "&", "(", ")", ";;", ";&", ";;&"]);
const REDIRECTS = ["<<<", "<<-", "&>>", "<<", ">>", ">&", "<&", "&>", "<>", ">|", ">", "<"];
const OPERATORS = [...REDIRECTS, ";;&", ";;", ";&", "&&", "||", "|&"];
const HEAVY_SCRIPTS = /^(build|typecheck|type-check|typecheck:.*|check-types|tsc)$/;
const TEST_SCRIPTS = /^(test|test:.*)$/;
const SHELLS = new Set(["bash", "sh", "dash", "zsh"]);
/** Commands that run another command: their flags that take a value, and leading operands. */
const WRAPPERS: Record<string, { valueFlags: string[]; operands?: number; needs?: string }> = {
  timeout: { valueFlags: ["-k", "--kill-after", "-s", "--signal"], operands: 1 },
  nice: { valueFlags: ["-n", "--adjustment"] },
  ionice: { valueFlags: ["-c", "--class", "-n", "--classdata"] },
  env: { valueFlags: ["-u", "--unset", "-C", "--chdir"] },
  stdbuf: { valueFlags: ["-i", "-o", "-e", "--input", "--output", "--error"] },
  exec: { valueFlags: [] },
  nohup: { valueFlags: [] },
  setsid: { valueFlags: [] },
  time: { valueFlags: ["-f", "--format", "-o", "--output"] },
  command: { valueFlags: [] },
  // Without --scope it starts a service and returns at once.
  "systemd-run": {
    valueFlags: ["-p", "--property", "-u", "--unit", "-E", "--setenv", "--slice", "--nice"],
    needs: "--scope",
  },
};
const DECLARE = new Set(["export", "local", "readonly", "declare", "typeset"]);
const SHELL_C_FLAG = /^-[A-Za-z]*c[A-Za-z]*$/;
const WATCH_FLAGS = new Set(["-w", "--watch", "--watchAll"]);
const TSC_INFO_FLAGS = new Set([
  "-v",
  "--version",
  "-h",
  "--help",
  "--init",
  "--showConfig",
  "--all",
  "--listFilesOnly",
]);
const BUN_BUILTINS = new Set([
  "test",
  "run",
  "x",
  "build",
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "update",
  "link",
  "unlink",
  "pm",
  "init",
  "create",
  "upgrade",
  "outdated",
  "publish",
  "audit",
  "info",
  "repl",
  "exec",
  "patch",
]);
const BUN_RUN_VALUE_FLAGS = new Set([
  "--cwd",
  "--filter",
  "-F",
  "--elide-lines",
  "--env-file",
  "--config",
  "-c",
  "--preload",
  "-r",
]);
const BUN_TEST_VALUE_FLAGS = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--preload",
  "-r",
  "--coverage-reporter",
  "--coverage-dir",
  "--reporter",
  "--reporter-outfile",
  "--max-concurrency",
  "--seed",
  "--cwd",
  "--env-file",
  "--config",
  "-c",
  "--path-ignore-patterns",
]);
const NPM_VALUE_FLAGS = new Set([
  "-w",
  "--workspace",
  "--prefix",
  "-C",
  "--dir",
  "--filter",
  "-F",
  "--cwd",
]);
const RUNNER_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--call"]);

export const ADMISSION_SKIP_PREFIX = "HARNERY_ADMISSION_SKIP=1";
/** Claude Code's maximum Bash timeout; a queued wait counts against it. */
export const BASH_TIMEOUT_MAX_MS = 600_000;
const LABEL_MAX = 70;

interface Word {
  value: string;
  start: number;
  end: number;
  quoted: boolean;
  /** `NAME=...` with the name and the equals sign outside quotes. */
  assignment: boolean;
}

type Lexeme = { kind: "word"; word: Word } | { kind: "op"; op: string; start: number };

/** One simple command, and what its surroundings say about it. */
interface SimpleCommand {
  /** Argument words, without assignments, redirects and reserved words. Empty for a bare assignment. */
  words: Word[];
  /** Leading `NAME=value` words. */
  assignments: Word[];
  /** A pipe or a redirect feeds its standard input. */
  stdin: boolean;
  /** An argument is a process substitution, which only this shell's own child can open. */
  substitution: boolean;
}

export interface GuardRules {
  /** Resource for the built-in heavy checks; they are left alone without it. */
  resource?: string;
  programs?: AdmissionGuardProgram[];
  /** The shell-ready command that takes a slot, up to its own options. */
  wrapper: (resource: string, durable: boolean) => string;
  /** Inserted between the wrapper's `--` and the command. */
  runner?: string;
}

export interface GuardedCommand {
  command: string;
  /** What was queued, in order: the resource, and the program when a rule named it. */
  queued: { resource: string; program?: string; durable: boolean }[];
}

function baseName(value: string): string {
  return value.split(/[\\/]/).at(-1) ?? value;
}

/**
 * Tokens with source offsets. Quotes stay opaque, heredoc bodies and comments
 * are skipped, and `$(` opens a nested command list.
 */
function lex(src: string): Lexeme[] {
  const out: Lexeme[] = [];
  const n = src.length;
  let heredocs: { end: string; tabs: boolean }[] = [];
  let pendingHeredoc: string | null = null;
  let i = 0;
  while (i < n) {
    const ch = src[i] as string;
    if (ch === "\\" && src[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (ch === "\n") {
      out.push({ kind: "op", op: ";", start: i });
      i += 1;
      for (const doc of heredocs) {
        while (i < n) {
          const found = src.indexOf("\n", i);
          const stop = found === -1 ? n : found;
          const line = src.slice(i, stop);
          i = stop + 1;
          if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.end) break;
        }
      }
      heredocs = [];
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      const found = src.indexOf("\n", i);
      i = found === -1 ? n : found;
      continue;
    }
    if (ch === "$" && src.startsWith("$(", i) && !src.startsWith("$((", i)) {
      out.push({ kind: "op", op: "(", start: i });
      i += 2;
      continue;
    }
    if (";|&()<>".includes(ch)) {
      const op = OPERATORS.find((candidate) => src.startsWith(candidate, i)) ?? ch;
      out.push({ kind: "op", op, start: i });
      if (op === "<<" || op === "<<-") pendingHeredoc = op;
      i += op.length;
      continue;
    }
    const start = i;
    let value = "";
    let quoted = false;
    while (i < n && !" \t\r\n;|&()<>".includes(src[i] as string)) {
      const c = src[i] as string;
      if (c === "'" || c === '"' || c === "`") {
        quoted = true;
        let close: number;
        if (c === "'") {
          close = src.indexOf(c, i + 1);
        } else {
          let j = i + 1;
          while (j < n && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
          close = j < n ? j : -1;
        }
        if (close === -1) close = n;
        value += src.slice(i + 1, close);
        i = close + 1;
      } else if (c === "$" && src.startsWith("$(", i)) {
        // A substitution inside a word keeps the word opaque to its end.
        let depth = 1;
        i += 2;
        while (i < n && depth) {
          if (src[i] === "(") depth += 1;
          else if (src[i] === ")") depth -= 1;
          i += 1;
        }
        quoted = true;
      } else if (c === "\\" && i + 1 < n) {
        value += src[i + 1];
        i += 2;
      } else {
        value += c;
        i += 1;
      }
    }
    const word: Word = {
      value,
      start,
      end: Math.min(i, n),
      quoted,
      assignment: ASSIGNMENT.test(src.slice(start, i)),
    };
    if (pendingHeredoc) {
      heredocs.push({ end: word.value, tabs: pendingHeredoc === "<<-" });
      pendingHeredoc = null;
    }
    out.push({ kind: "word", word });
  }
  return out;
}

/** Every simple command, in order, split at the shell's separators. */
function simpleCommands(tokens: Lexeme[]): SimpleCommand[] {
  const commands: SimpleCommand[] = [];
  const empty = (stdin: boolean): SimpleCommand => ({
    words: [],
    assignments: [],
    stdin,
    substitution: false,
  });
  let current = empty(false);
  let skipNext = false;
  const finish = (piped: boolean): void => {
    if (current.words.length || current.assignments.length) {
      commands.push(current);
      current = empty(piped);
    } else if (piped) {
      current.stdin = true;
    }
    skipNext = false;
  };
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k] as Lexeme;
    const next = tokens[k + 1];
    if (
      token.kind === "word" &&
      /^\d+$/.test(token.word.value) &&
      !token.word.quoted &&
      next?.kind === "op" &&
      REDIRECTS.includes(next.op) &&
      next.start === token.word.end
    ) {
      continue; // the 2 in 2>&1 is a file descriptor, not an argument
    }
    if (token.kind === "op") {
      if (SEPARATORS.has(token.op)) {
        finish(token.op === "|" || token.op === "|&");
        continue;
      }
      const substitution =
        (token.op === "<" || token.op === ">") &&
        next?.kind === "op" &&
        next.op === "(" &&
        next.start === token.start + 1;
      if (substitution && !skipNext) {
        current.substitution = true;
      } else if (token.op.startsWith("<") && token.op !== "<&") {
        const empties =
          token.op === "<" && next?.kind === "word" && next.word.value === "/dev/null";
        const before = tokens[k - 1];
        const other =
          before?.kind === "word" &&
          before.word.end === token.start &&
          /^[1-9]\d*$/.test(before.word.value);
        if (!empties && !other) current.stdin = true;
      }
      skipNext = true;
      continue;
    }
    const word = token.word;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!current.words.length) {
      if (!word.quoted && !current.assignments.length && RESERVED.has(word.value)) continue;
      if (word.assignment) {
        current.assignments.push(word);
        continue;
      }
    }
    current.words.push(word);
  }
  finish(false);
  return commands;
}

/** Arguments that are not flags or flag values. */
function positional(args: string[], valueFlags: Set<string> = new Set()): string[] {
  const out: string[] = [];
  let skip = false;
  for (const arg of args) {
    if (skip) {
      skip = false;
      continue;
    }
    if (arg === "--") continue;
    if (arg.startsWith("-")) {
      if (valueFlags.has(arg)) skip = true;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function intersects(args: string[], set: Set<string>): boolean {
  return args.some((arg) => set.has(arg));
}

function tscHeavy(args: string[]): boolean {
  return !intersects(args, TSC_INFO_FLAGS) && !intersects(args, WATCH_FLAGS);
}

function scriptHeavy(script: string, rest: string[]): boolean {
  if (intersects(rest, WATCH_FLAGS)) return false;
  if (HEAVY_SCRIPTS.test(script)) return true;
  return TEST_SCRIPTS.test(script) && positional(rest).length === 0;
}

/** A package binary launched by npx/bunx/yarn/pnpm exec/node_modules/.bin. */
function runBin(name: string, args: string[]): boolean {
  if (name === "tsc" || name === "typescript" || name.startsWith("typescript@")) {
    return tscHeavy(args);
  }
  if (name === "next" || name.startsWith("next@")) {
    return args[0] === "build" && !args.includes("-h") && !args.includes("--help");
  }
  return false;
}

/** Skip npx/bunx options to the binary name, then judge it. */
function runnerBin(args: string[], valueFlags: Set<string>): boolean {
  let i = 0;
  while (i < args.length && (args[i] as string).startsWith("-")) {
    i += valueFlags.has(args[i] as string) ? 2 : 1;
  }
  return i < args.length && runBin(args[i] as string, args.slice(i + 1));
}

function skipFlags(args: string[], valueFlags: Set<string>): number {
  let i = 0;
  while (i < args.length && (args[i] as string).startsWith("-")) {
    i += valueFlags.has(args[i] as string) ? 2 : 1;
  }
  return i;
}

/**
 * How many leading arguments only run the rest (timeout 60, nice -n 5, env
 * A=b, time), or -1 for a shell builtin with options of its own: `command -v`
 * only asks about a name, and a wrapper cannot go between `exec -a` and its value.
 */
function wrapperLength(args: string[]): number {
  let at = 0;
  while (at < args.length) {
    const cmd = baseName(args[at] as string);
    const wrapper = Object.hasOwn(WRAPPERS, cmd) ? WRAPPERS[cmd] : undefined;
    if (!wrapper || (wrapper.needs && !args.includes(wrapper.needs, at))) break;
    at += 1;
    if ((cmd === "command" || cmd === "exec") && args[at]?.startsWith("-")) return -1;
    while (at < args.length) {
      const arg = args[at] as string;
      if (arg.startsWith("-")) at += wrapper.valueFlags.includes(arg) ? 2 : 1;
      else if ((cmd === "env" || cmd === "time") && ASSIGNMENT.test(arg)) at += 1;
      else break;
    }
    at += wrapper.operands ?? 0;
  }
  return at;
}

/** The script of `bash -c '<script>'`, or undefined for any other command. */
function shellScript(args: string[]): string | undefined {
  if (!SHELLS.has(baseName(args[0] ?? "").replace(/\.exe$/i, ""))) return undefined;
  const flag = args.findIndex((arg, k) => k > 0 && SHELL_C_FLAG.test(arg));
  return flag === -1 ? undefined : args[flag + 1];
}

/** Variables set to plain text earlier in the same command line. */
type Variables = Map<string, string>;

function expand(value: string, variables: Variables): string {
  return value.replace(
    /\$(?:\{(\w+)(?::?-([^}]*))?\}|(\w+))/g,
    (whole, braced: string | undefined, fallback: string | undefined, bare: string | undefined) =>
      variables.get((braced ?? bare) as string) ?? fallback ?? whole,
  );
}

function remember(command: SimpleCommand, variables: Variables): void {
  const set = DECLARE.has(command.words[0]?.value ?? "")
    ? command.words.filter((word) => word.assignment)
    : command.words.length
      ? [] // NAME=value in front of a command does not reach that command's own words
      : command.assignments;
  for (const { value } of set) {
    const at = value.indexOf("=");
    variables.set(value.slice(0, at), expand(value.slice(at + 1), variables));
  }
}

/** The command's arguments with variables filled in; an unquoted one splits into words. */
function expandedArgs(words: Word[], variables: Variables): string[] {
  return words.flatMap((word) => {
    const value = expand(word.value, variables);
    return word.quoted || value === word.value ? [value] : value.split(/\s+/).filter(Boolean);
  });
}

/** True when the executable's file name is `program`, with or without a version or `.exe`. */
function isProgram(executable: string, program: string): boolean {
  const name = baseName(executable)
    .toLowerCase()
    .replace(/\.exe$/, "");
  const wanted = program.toLowerCase().replace(/\.exe$/, "");
  return name.startsWith(wanted) && /^(?:[-_]?\d[\w.]*)?$/.test(name.slice(wanted.length));
}

function matchProgram(
  args: string[],
  programs: AdmissionGuardProgram[],
): AdmissionGuardProgram | undefined {
  const end = args.indexOf("--");
  // What follows `--` belongs to a script the program runs, not to the program.
  const own = args.slice(1, end === -1 ? undefined : end);
  const has = (flags: string[]): boolean =>
    own.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  return programs.find(
    (rule) =>
      isProgram(args[0] ?? "", rule.program) &&
      (!rule.args_any || has(rule.args_any)) &&
      !has(rule.args_none ?? []),
  );
}

interface Match {
  resource: string;
  program?: AdmissionGuardProgram;
  /** Shown in the queue; the command as written when absent. */
  label?: string;
}

/** The slot a simple command needs, or undefined when it can just run. */
function classify(
  command: SimpleCommand,
  rules: GuardRules,
  variables: Variables,
  functions: Set<string>,
  depth = 0,
): Match | undefined {
  const literal = command.words.map((word) => word.value);
  const expanded = expandedArgs(command.words, variables);
  const wrapped = wrapperLength(expanded);
  if (wrapped === -1) return undefined;
  const args = expanded.slice(wrapped);
  const script = shellScript(args);
  if (script !== undefined) {
    if (depth >= 2) return undefined;
    const inner = simpleCommands(lex(script));
    const known = new Map(variables);
    const found = inner.flatMap((each) => {
      const match = classify(each, rules, known, functions, depth + 1);
      remember(each, known);
      return match ? [{ ...match, label: undefined }] : [];
    });
    return found.find((match) => match.program) ?? found[0];
  }
  if (!command.substitution && !functions.has(literal[0] ?? "")) {
    const program = matchProgram(args, rules.programs ?? []);
    if (program) {
      return {
        resource: program.resource,
        program,
        label: [baseName(args[0] as string), ...args.slice(1)].join(" "),
      };
    }
  }
  const plain = wrapperLength(literal);
  return rules.resource && plain !== -1 && isHeavy(literal.slice(plain))
    ? { resource: rules.resource }
    : undefined;
}

/** True when these arguments, without wrappers, are a heavy check. */
function isHeavy(args: string[]): boolean {
  if (!args.length) return false;
  const cmd = baseName(args[0] as string);
  const rest = args.slice(1);
  if (cmd === "tsc") return tscHeavy(rest);
  if (cmd === "next") return runBin("next", rest);
  if (cmd === "node") {
    const script = rest.find((arg) => !arg.startsWith("-")) ?? "";
    const after = rest.slice(rest.indexOf(script) + 1);
    if (script.endsWith("/tsc") || script.endsWith("typescript/bin/tsc")) return tscHeavy(after);
    if (script.endsWith("/next") || script.endsWith("next/dist/bin/next")) {
      return runBin("next", after);
    }
    return false;
  }
  if (cmd === "npx" || cmd === "bunx" || cmd === "pnpx") return runnerBin(rest, RUNNER_VALUE_FLAGS);
  if (cmd === "bun") {
    const i = skipFlags(rest, BUN_RUN_VALUE_FLAGS);
    if (i >= rest.length) return false;
    const sub = rest[i] as string;
    const tail = rest.slice(i + 1);
    if (sub === "x") return runnerBin(tail, new Set(["-p", "--package"]));
    if (sub === "test") {
      return !intersects(tail, WATCH_FLAGS) && positional(tail, BUN_TEST_VALUE_FLAGS).length === 0;
    }
    if (sub === "run") {
      const j = skipFlags(tail, BUN_RUN_VALUE_FLAGS);
      if (j >= tail.length) return false;
      const script = tail[j] as string;
      return scriptHeavy(script, tail.slice(j + 1)) || runBin(script, tail.slice(j + 1));
    }
    if (BUN_BUILTINS.has(sub) || sub.includes("/") || /\.(ts|js|tsx|mjs|cjs)$/.test(sub)) {
      return false;
    }
    return scriptHeavy(sub, tail) || runBin(sub, tail);
  }
  if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn") {
    const i = skipFlags(rest, NPM_VALUE_FLAGS);
    if (i >= rest.length) return false;
    const sub = rest[i] as string;
    const tail = rest.slice(i + 1);
    if (sub === "test" || sub === "t" || sub === "tst") return scriptHeavy("test", tail);
    if (["run", "run-script", "rum", "urn"].includes(sub)) {
      const j = skipFlags(tail, NPM_VALUE_FLAGS);
      return j < tail.length && scriptHeavy(tail[j] as string, tail.slice(j + 1));
    }
    if (sub === "exec" || sub === "dlx") return runnerBin(tail, RUNNER_VALUE_FLAGS);
    // pnpm <script> and yarn <script|bin> run package scripts and bins directly.
    if (cmd !== "npm") return scriptHeavy(sub, tail) || runBin(sub, tail);
    return false;
  }
  return false;
}

/**
 * Offset to insert the wrapper: before binary wrappers, after the shell
 * keywords and builtins that `admission run` could not exec. Also after
 * `setsid`, which would return at once and free the slot while the command
 * still runs.
 */
function insertionPoint(words: Word[]): number {
  const values = words.map((word) => word.value);
  const leading = values.slice(0, Math.max(0, wrapperLength(values)));
  const session = leading.map(baseName).lastIndexOf("setsid");
  if (session !== -1) {
    const after = words.slice(session + 1).find((word) => !word.value.startsWith("-"));
    if (after) return after.start;
  }
  for (let k = 0; k < words.length; k++) {
    const word = words[k] as Word;
    const keyword =
      !word.quoted &&
      (word.value === "time" ||
        word.value === "command" ||
        word.value === "exec" ||
        (k > 0 && words[0]?.value === "time" && (word.value === "-p" || word.assignment)));
    if (!keyword) return word.start;
  }
  return (words[0] as Word).start;
}

/** POSIX single-quote a word when it needs quoting (shlex.quote semantics). */
export function shellQuote(value: string): string {
  if (value === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** True when a simple command already queues through admission on purpose. */
function alreadyAdmitted(words: Word[]): boolean {
  const first = baseName(words[0]?.value ?? "");
  if (first === "heavy-slot") return true;
  const values = words.map((word) => word.value);
  const at = values.indexOf("admission");
  return at !== -1 && values[at + 1] === "run";
}

/** Names the command line defines as shell functions, which no other process can run. */
function definedFunctions(tokens: Lexeme[]): Set<string> {
  const names = new Set<string>();
  tokens.forEach((token, k) => {
    const [open, close] = [tokens[k + 1], tokens[k + 2]];
    if (token.kind !== "word" || open?.kind !== "op" || close?.kind !== "op") return;
    if (open.op === "(" && close.op === ")") names.add(token.word.value);
  });
  return names;
}

/**
 * Put each simple command that needs a slot behind `admission run`, or return
 * null when nothing changes. Everything else stays byte for byte.
 */
export function rewriteForAdmission(command: string, rules: GuardRules): GuardedCommand | null {
  if (command.includes(ADMISSION_SKIP_PREFIX)) return null;
  const tokens = lex(command);
  const commands = simpleCommands(tokens);
  if (commands.some(({ words }) => alreadyAdmitted(words))) return null;
  const functions = definedFunctions(tokens);
  const variables: Variables = new Map();
  const queued: GuardedCommand["queued"] = [];
  let out = "";
  let copied = 0;
  for (const simple of commands) {
    const { words } = simple;
    const match = words.length ? classify(simple, rules, variables, functions) : undefined;
    remember(simple, variables);
    if (!match) continue;
    const at = insertionPoint(words);
    let label = (match.label ?? command.slice((words[0] as Word).start, (words.at(-1) as Word).end))
      .split(/\s+/)
      .filter(Boolean)
      .join(" ");
    if (label.length > LABEL_MAX) label = `${label.slice(0, LABEL_MAX - 1)}~`;
    const durable = match.program !== undefined && !simple.stdin;
    const wrapper = rules.wrapper(match.resource, durable);
    out +=
      `${command.slice(copied, at)}${wrapper} --label ${shellQuote(`agent: ${label}`)} -- ` +
      (rules.runner ? `${rules.runner} ` : "");
    copied = at;
    queued.push({
      resource: match.resource,
      ...(match.program ? { program: match.program.program } : {}),
      durable,
    });
  }
  return queued.length ? { command: out + command.slice(copied), queued } : null;
}

const SHELL_TOOLS = new Set(["bash", "shell", "shell_command", "exec_command", "local_shell"]);

/** Normalized shell-tool name, or null for any other tool. */
export function shellToolName(toolName: unknown): string | null {
  if (typeof toolName !== "string") return null;
  const name = toolName.toLowerCase().replace(/^functions\./, "");
  return SHELL_TOOLS.has(name) ? name : null;
}

export interface AdmissionRewrite {
  updatedInput: Record<string, unknown>;
  queued: GuardedCommand["queued"];
}

/**
 * Rewrite a shell tool's input so its heavy commands queue for admission.
 * Handles `command` or `cmd` as a string, or as an argv such as
 * ["bash", "-lc", "<script>"]. With `posixOnly`, an input that does not name
 * its shell is left alone. Returns null when nothing changes.
 */
export function admissionRewriteForTool(
  toolName: unknown,
  toolInput: unknown,
  rules: GuardRules,
  posixOnly = false,
): AdmissionRewrite | null {
  if (shellToolName(toolName) === null) return null;
  let input = toolInput;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      return null;
    }
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "cmd"]) {
    const value = record[key];
    if (typeof value === "string") {
      if (posixOnly) return null;
      const next = rewriteForAdmission(value, rules);
      return next && { updatedInput: { ...record, [key]: next.command }, queued: next.queued };
    }
    if (Array.isArray(value) && value.length && value.every((v) => typeof v === "string")) {
      const argv = value as string[];
      if (
        argv.length >= 3 &&
        SHELLS.has(baseName(argv[0] as string).replace(/\.exe$/i, "")) &&
        SHELL_C_FLAG.test(argv[argv.length - 2] as string)
      ) {
        const next = rewriteForAdmission(argv[argv.length - 1] as string, rules);
        return (
          next && {
            updatedInput: { ...record, [key]: [...argv.slice(0, -1), next.command] },
            queued: next.queued,
          }
        );
      }
      if (posixOnly) return null;
      const next = rewriteForAdmission(argv.map(shellQuote).join(" "), rules);
      return (
        next && {
          updatedInput: { ...record, [key]: ["bash", "-c", next.command] },
          queued: next.queued,
        }
      );
    }
  }
  return null;
}

export interface AdmissionHookInput {
  adapter: string;
  /** Admission resource for heavy checks (`admission.guard.resource`). */
  resource?: string;
  /** Programs queued by name (`admission.guard.programs`). */
  programs?: AdmissionGuardProgram[];
  /** Host bin name used in the wrapper and the agent-facing note. */
  bin: string;
  /**
   * Project whose admission config `admission run` should read. A nested
   * checkout with its own `.harnery/` would otherwise shadow the host's
   * resource settings for a shell started inside it.
   */
  projectRoot?: string;
  toolName: unknown;
  toolInput: unknown;
  cwd?: unknown;
  /** True when HARNERY_ADMISSION_SKIP=1 or HARNERY_ADMISSION_HELD is set for the hook. */
  skip?: boolean;
  platform?: string;
  /** False when the host bin is known to be missing from the shell's PATH. */
  binAvailable?: boolean;
}

/**
 * Whether the agent's shell shares this process's machine and reads POSIX
 * syntax. A Linux hook that sees a Windows workspace is serving a shell on the
 * Windows side, whose work this machine's queue does not count. On Windows
 * itself, Claude Code's Bash tool is Git Bash; a tool that does not say which
 * shell it uses may be PowerShell, which drops `--` and rewrites quotes.
 */
function shellSupport(input: AdmissionHookInput): "any" | "named-shell" | "none" {
  const cwd = typeof input.cwd === "string" ? input.cwd : "";
  if (cwd.startsWith("\\\\")) return "none";
  if (input.platform !== "win32") return /^[A-Za-z]:[\\/]/.test(cwd) ? "none" : "any";
  if (input.binAvailable === false) return "none";
  return input.adapter === "claude-code" ? "any" : "named-shell";
}

/**
 * On Windows a native process cannot start the scripts Git Bash runs by name
 * (`npx`, `tsc`), so the slot hands the command back to the same bash. That
 * bash stays as the command's parent, which is how a cancel finds the rest.
 */
const GIT_BASH_RUNNER = `"$BASH" -c '"$@"; exit $?' bash`;

/** What the agent needs to know about a command that was changed under it. */
function queueNote(bin: string, queued: GuardedCommand["queued"]): string {
  const resources = [...new Set(queued.map((each) => each.resource))];
  const names = [...new Set(queued.flatMap((each) => each.program ?? []))];
  const checks = queued.some((each) => !each.program);
  const what = [
    ...(checks ? ["heavy check"] : []),
    ...names.map((name) => `\`${name}\` launch`),
  ].join(" and ");
  const slots = resources.map((name) => `\`${name}\``).join(" and ");
  const status = resources.length === 1 ? ` --resource ${shellQuote(resources[0] as string)}` : "";
  return (
    `Harnery queued this command's ${what} for a machine-wide ${slots} admission slot, so it ` +
    `may wait first; \`${bin} admission status${status}\` shows the queue. ` +
    (queued.some((each) => each.durable)
      ? `The ${names.map((name) => `\`${name}\``).join(" and ")} launch runs as a job of its own: ` +
        `if this shell is stopped or reaches its time limit, queued or running, the job carries ` +
        `on, so do not start it again. Its job directory is on stderr and in \`${bin} admission ` +
        `jobs\`; \`${bin} admission attach <job-dir>\` shows all of its output and ` +
        `\`${bin} admission cancel <job-dir>\` stops it. `
      : "") +
    `Prefix ${ADMISSION_SKIP_PREFIX} to run ungated on purpose.`
  );
}

/**
 * The PreToolUse output that queues a shell command's heavy commands, or null
 * to let the command run as written. Claude Code applies `updatedInput`
 * under the session's own permission rules, so no decision is sent, and its
 * Bash timeout is raised to the maximum because a queued wait counts against
 * it. Codex applies a rewrite only beside `permissionDecision: "allow"`.
 * Cursor and OpenCode have no rewrite channel.
 */
export function admissionHookOutput(input: AdmissionHookInput): Record<string, unknown> | null {
  if (input.skip) return null;
  if (
    input.adapter !== "claude-code" &&
    input.adapter !== "codex" &&
    input.adapter !== "antigravity"
  )
    return null;
  const support = shellSupport(input);
  if (support === "none") return null;
  const rules: GuardRules = {
    ...(input.resource ? { resource: input.resource } : {}),
    ...(input.programs ? { programs: input.programs } : {}),
    wrapper: (resource, durable) =>
      `${shellQuote(input.bin)} admission run ${durable ? "--durable " : ""}` +
      `--resource ${shellQuote(resource)}` +
      (input.projectRoot ? ` --project-root ${shellQuote(input.projectRoot)}` : ""),
    ...(input.platform === "win32" ? { runner: GIT_BASH_RUNNER } : {}),
  };
  const rewrite = admissionRewriteForTool(
    input.toolName,
    input.toolInput,
    rules,
    support === "named-shell",
  );
  if (!rewrite) return null;
  const updatedInput = rewrite.updatedInput;
  if (input.adapter === "antigravity") {
    const rewritten = typeof updatedInput.command === "string" ? updatedInput.command : null;
    if (!rewritten) return null;
    return {
      decision: "allow",
      overwrite: { CommandLine: rewritten },
    };
  }
  const output: Record<string, unknown> = { hookEventName: "PreToolUse", updatedInput };
  if (input.adapter === "codex") {
    output.permissionDecision = "allow";
  } else {
    if (shellToolName(input.toolName) === "bash" && !updatedInput.run_in_background) {
      const current = updatedInput.timeout;
      if (typeof current !== "number" || current < BASH_TIMEOUT_MAX_MS) {
        updatedInput.timeout = BASH_TIMEOUT_MAX_MS;
      }
    }
    output.additionalContext = queueNote(input.bin, rewrite.queued);
  }
  return { hookSpecificOutput: output };
}
