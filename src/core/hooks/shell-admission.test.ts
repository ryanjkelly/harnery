import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import {
  admissionHookOutput,
  admissionRewriteForTool,
  BASH_TIMEOUT_MAX_MS,
  type GuardRules,
  rewriteForAdmission,
} from "./shell-admission.ts";

const CHECKS: GuardRules = { resource: "build", wrapper: () => "HS" };
const wrapped = (command: string): string | null =>
  rewriteForAdmission(command, CHECKS)?.command ?? null;

const ENCODER = {
  program: "encoder",
  resource: "media",
  args_any: ["-b", "--batch"],
  args_none: ["-h", "--help", "--version"],
};
const PROGRAMS: GuardRules = {
  programs: [ENCODER],
  wrapper: (resource, durable) => `Q-${resource}${durable ? "-job" : ""}`,
};
const launched = (command: string): string | null =>
  rewriteForAdmission(command, PROGRAMS)?.command.replace(
    / --label (?:'[^']*'|"[^"]*"|[^\s'"]+)+ --/g,
    ":",
  ) ?? null;

const HEAVY = [
  "npx tsc --noEmit -p .",
  "tsc --noEmit",
  "tsc -b",
  "./node_modules/.bin/tsc --noEmit",
  "node node_modules/typescript/bin/tsc -p .",
  "bunx tsc --noEmit",
  "bun x tsc",
  "pnpm exec tsc --noEmit",
  "yarn tsc",
  "npm exec -- tsc -p .",
  "npx -p typescript tsc",
  "timeout 590 npx tsc --noEmit -p .",
  "timeout -s KILL 600 npx tsc --noEmit",
  "nice -n 10 npx tsc",
  "CI=1 NODE_OPTIONS=--max-old-space-size=4096 npx tsc --noEmit",
  "cd app && npx tsc --noEmit -p . 2>&1 | tail -20",
  "bun test",
  "bun test --bail",
  "bun test --timeout 30000",
  "bun run test",
  "bun run --cwd pkg test",
  "bun run build",
  "bun run typecheck",
  "bun typecheck",
  "npm test",
  "npm run build",
  "pnpm build",
  "yarn test",
  "next build",
  "npx next build",
  "bash -lc 'cd app && npx tsc --noEmit'",
  "if npx tsc --noEmit; then echo ok; fi",
  "time npx tsc --noEmit",
  "echo start; npx tsc --noEmit\necho done",
  "x=1; (cd app && bun run build)",
  "echo $(npx tsc --noEmit | wc -l)",
  // A path that merely contains a wrapper's name is not a wrapper.
  "cd /tmp/heavy-slot-demo && npx tsc --noEmit -p . ; echo tsc-exit=$?",
  "cat docs/admission-run.md; bun test",
];

const LIGHT = [
  "npx tsc --version",
  "tsc -v",
  "tsc --help",
  "npx tsc --init",
  "tsc -w",
  "npx tsc --watch",
  "bun test src/foo.test.ts",
  "bun test lib/",
  "bun test --watch",
  "bun run test src/x.test.ts",
  "bun run --cwd pkg test src/x.test.ts",
  "bun run dev",
  "bun build ./src/index.ts --outdir dist",
  "bun install",
  "bun run src/script.ts",
  "npm install",
  "npm run dev",
  "npx prettier --check .",
  "next dev",
  "npx next lint",
  'echo "npx tsc --noEmit"',
  "grep -rn tsc .",
  "which tsc",
  "command -v tsc",
  "type tsc",
  "ls tsc",
  "git commit -m 'run npx tsc'",
  "cat <<'EOF' > notes.md\nnpx tsc --noEmit\nEOF",
  "# npx tsc\nls",
  "heavy-slot -- npx tsc --noEmit -p .",
  "/home/x/bin/heavy-slot --label t -- bun test",
  "harn admission run --resource build -- npx tsc --noEmit",
  "cd app && CI=1 harn admission run --resource build -- bun test",
  "HARNERY_ADMISSION_SKIP=1 npx tsc --noEmit",
  "cat package.json | grep build",
  "for f in a b; do bun test $f; done",
];

describe("heavy command detection", () => {
  for (const command of HEAVY) {
    test(`wraps ${JSON.stringify(command)}`, () => {
      expect(wrapped(command)).not.toBeNull();
    });
  }
  for (const command of LIGHT) {
    test(`passes ${JSON.stringify(command)}`, () => {
      expect(wrapped(command)).toBeNull();
    });
  }
});

describe("rewrite", () => {
  test("bare typecheck", () => {
    expect(wrapped("npx tsc --noEmit -p .")).toBe(
      "HS --label 'agent: npx tsc --noEmit -p .' -- npx tsc --noEmit -p .",
    );
  });

  test("only the heavy segment is wrapped", () => {
    expect(wrapped("cd app && timeout 590 npx tsc --noEmit -p . 2>&1 | tail -20")).toBe(
      "cd app && HS --label 'agent: timeout 590 npx tsc --noEmit -p .' -- " +
        "timeout 590 npx tsc --noEmit -p . 2>&1 | tail -20",
    );
  });

  test("assignments stay in front", () => {
    expect(wrapped("CI=1 bun test")).toBe("CI=1 HS --label 'agent: bun test' -- bun test");
  });

  test("a shell keyword stays in front", () => {
    expect(wrapped("time npx tsc")).toBe("time HS --label 'agent: time npx tsc' -- npx tsc");
  });

  test("each heavy segment gets its own slot", () => {
    expect(wrapped("npx tsc -p a && npx tsc -p b")).toBe(
      "HS --label 'agent: npx tsc -p a' -- npx tsc -p a && " +
        "HS --label 'agent: npx tsc -p b' -- npx tsc -p b",
    );
  });

  test("shell -c wraps the shell", () => {
    const out = wrapped("bash -lc 'npx tsc'") ?? "";
    expect(out.startsWith("HS --label ")).toBe(true);
    expect(out.endsWith(" -- bash -lc 'npx tsc'")).toBe(true);
  });

  test("a heredoc body is left alone", () => {
    expect(wrapped("cat <<'EOF' > a.md\nnpx tsc\nEOF\nnpx tsc --noEmit")).toBe(
      "cat <<'EOF' > a.md\nnpx tsc\nEOF\nHS --label 'agent: npx tsc --noEmit' -- npx tsc --noEmit",
    );
  });

  test("a long label is trimmed", () => {
    const out = wrapped(`npx tsc --noEmit -p ${"x".repeat(120)}`) ?? "";
    const label = out.split("'")[1] ?? "";
    expect(label.length).toBeLessThanOrEqual(80);
    expect(label.endsWith("~")).toBe(true);
  });
});

describe("programs queued by name", () => {
  const QUEUED: [string, string][] = [
    ["encoder -b a.scene", "Q-media-job: encoder -b a.scene"],
    ["/opt/encoder-4.5.14/encoder -b a", "Q-media-job: /opt/encoder-4.5.14/encoder -b a"],
    ["encoder-4.5 --batch a", "Q-media-job: encoder-4.5 --batch a"],
    [
      "'C:\\Program Files\\E\\Encoder.exe' -b a",
      "Q-media-job: 'C:\\Program Files\\E\\Encoder.exe' -b a",
    ],
    ["nice -n 5 encoder -b a", "Q-media-job: nice -n 5 encoder -b a"],
    ["timeout -k 5 580 encoder -b a", "Q-media-job: timeout -k 5 580 encoder -b a"],
    ["env -u DISPLAY A=1 encoder -b a", "Q-media-job: env -u DISPLAY A=1 encoder -b a"],
    [
      "nohup ionice -c 3 encoder -b a > log 2>&1 &",
      "Q-media-job: nohup ionice -c 3 encoder -b a > log 2>&1 &",
    ],
    ["cd x && encoder -b a | tail -2", "cd x && Q-media-job: encoder -b a | tail -2"],
    ["time A=1 encoder -b a", "time A=1 Q-media-job: encoder -b a"],
    [
      "systemd-run --user --scope -q -p MemoryMax=3G encoder -b a",
      "Q-media-job: systemd-run --user --scope -q -p MemoryMax=3G encoder -b a",
    ],
    // A launcher that returns at once stays outside, or the slot would be free too early.
    ["setsid -f nice encoder -b a &", "setsid -f Q-media-job: nice encoder -b a &"],
    // The path in a variable, which is how scripts usually write it.
    [
      'E=/opt/e/encoder; time timeout 9 "$E" -b a > log 2>&1',
      'E=/opt/e/encoder; time Q-media-job: timeout 9 "$E" -b a > log 2>&1',
    ],
    ["E=/e/encoder F=1 && $E -b a", "E=/e/encoder F=1 && Q-media-job: $E -b a"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    ["E=/e/encoder\n${E} -b a", "E=/e/encoder\nQ-media-job: ${E} -b a"],
    ['"$HOME/bin/encoder" -b a', 'Q-media-job: "$HOME/bin/encoder" -b a'],
    [
      "E=/e/encoder; for p in a b; do (nice -n 5 $E -b $p | tail -2) & done; wait",
      "E=/e/encoder; for p in a b; do (Q-media-job: nice -n 5 $E -b $p | tail -2) & done; wait",
    ],
    [
      "(encoder -b a & encoder -b b & wait)",
      "(Q-media-job: encoder -b a & Q-media-job: encoder -b b & wait)",
    ],
    [
      "if true; then encoder -b a; fi < /dev/null",
      "if true; then Q-media-job: encoder -b a; fi < /dev/null",
    ],
    [
      "case $1 in a) encoder -b a;; esac; encoder -b b",
      "case $1 in a) Q-media-job: encoder -b a;; esac; Q-media-job: encoder -b b",
    ],
    ["(ls) | cat; encoder -b a", "(ls) | cat; Q-media-job: encoder -b a"],
    [
      "done=1; while read x; do echo $x; done < list; encoder -b a",
      "done=1; while read x; do echo $x; done < list; Q-media-job: encoder -b a",
    ],
    // After `--` the arguments belong to the program's own script.
    ["encoder -b a -- --help", "Q-media-job: encoder -b a -- --help"],
    // The shell's input is needed, and a job of its own would not have it.
    ["cat list | encoder -b -", "cat list | Q-media: encoder -b -"],
    ["encoder -b - < list", "Q-media: encoder -b - < list"],
    ["encoder -b - <<EOF\nencoder -b x\nEOF", "Q-media: encoder -b - <<EOF\nencoder -b x\nEOF"],
    ["encoder -b a < /dev/null", "Q-media-job: encoder -b a < /dev/null"],
  ];
  for (const [command, expected] of QUEUED) {
    test(`queues ${JSON.stringify(command)}`, () => {
      expect(launched(command)).toBe(expected);
    });
  }

  for (const command of [
    "encoder",
    "encoder a.scene",
    "encoder --version",
    "encoder -b --help",
    "encoder a -- -b",
    "encoder-tools -b a",
    "myencoder -b a",
    "echo encoder -b a",
    'echo "encoder -b a"',
    "git commit -m 'run encoder -b a'",
    "cat <<'EOF' > run.sh\nencoder -b a\nEOF",
    "# encoder -b a\nls",
    "pgrep -af 'encoder -b'",
    "which encoder; ls /opt/encoder -b",
    "command -v encoder -b",
    "E=/opt/encoder; echo $E -b",
    "E=/opt/encoder ls -b",
    "E=/opt/other; $E -b a",
    "encoder(){ echo hi; }; encoder -b a",
    "encoder -b --script <(make-script)",
    // A whole script in one slot would give the slot back too early, and share it.
    "bash -c 'cd x; encoder -b a'",
    "bash -c 'encoder -b a & encoder -b b & wait'",
    "bash -c 'encoder -b a &'",
    // The variable may hold something else.
    "E=other; (E=encoder); $E -b a",
    "E=other; false && E=encoder; $E -b a",
    "false && E=encoder; $E -b a",
    "if false; then E=encoder; fi; $E -b a",
    "E=encoder | cat; $E -b a",
    "E=encoder & $E -b a",
    "E=encoder; E=other; $E -b a",
    "E=encoder; read E; $E -b a",
    "E=encoder; for E in a b; do $E -b a; done",
    "E=encoder; . ./settings; $E -b a",
    "E=encoder $E -b a",
    "$E -b a; E=encoder",
    "E=$(which encoder); $E -b a",
    'export E="nice /opt/encoder"\n$E -b a',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    '"${ENC:-encoder}" -b a',
    // Elements of a list, not commands.
    "argv=(encoder -b a); declare -p argv",
    "argv=(\n  encoder -b a\n)",
    // What it reads is decided somewhere else, or cannot be told.
    "encoder -b - <&3 3< list",
    "(encoder -b -) <<<text",
    "cat list | (cat; encoder -b -)",
    "cat list |\n{ encoder -b -; }",
    "while read x; do encoder -b $x; done < list",
    "cat list | while read x; do encoder -b $x; done",
    "exec < list; encoder -b -",
    "tee >(encoder -b -) < list",
    "encoder -b - $(ls) < list",
    "one(){ encoder -b -; }; one < list",
    "function one { encoder -b -; }; one < list",
    // The rest of a word or of an argument list, not a command.
    "$(dirname x)/encoder -b a",
    "echo $(ls) encoder -b a",
    // Not valid as far as can be told.
    "encoder -b a; done",
    "systemd-run --user encoder -b a",
    "HARNERY_ADMISSION_SKIP=1 encoder -b a",
    "harn admission run --resource media -- encoder -b a",
    "harn render a",
    "npx tsc --noEmit",
  ]) {
    test(`passes ${JSON.stringify(command)}`, () => {
      expect(launched(command)).toBeNull();
    });
  }

  test("without filters every launch queues; with no rule none does", () => {
    const any = { ...PROGRAMS, programs: [{ program: "encoder", resource: "media" }] };
    expect(rewriteForAdmission("encoder", any)?.queued).toEqual([
      { resource: "media", program: "encoder", durable: true },
    ]);
    expect(rewriteForAdmission("encoder -b a", CHECKS)).toBeNull();
  });

  test("the label names the program, not the variable", () => {
    const out = rewriteForAdmission('E=/opt/e/encoder; nice "$E" -b a.scene', PROGRAMS);
    expect(out?.command).toContain("--label 'agent: encoder -b a.scene' -- nice");
  });

  test("a check and a program in one command each use their own slot", () => {
    const both = { ...PROGRAMS, resource: "build" };
    const out = rewriteForAdmission("npx tsc && encoder -b a", both);
    expect(out?.queued).toEqual([
      { resource: "build", durable: false },
      { resource: "media", program: "encoder", durable: true },
    ]);
    expect(out?.command).toBe(
      "Q-build --label 'agent: npx tsc' -- npx tsc && " +
        "Q-media-job --label 'agent: encoder -b a' -- encoder -b a",
    );
  });
});

test("a check keeps its slot in a script, but is no command in a list or after a substitution", () => {
  const checks = (command: string) => rewriteForAdmission(command, CHECKS)?.command;
  expect(checks("bash -c 'echo hi; encoder -b a; npx tsc'")).toStartWith("HS ");
  const both = { ...PROGRAMS, resource: "build" };
  expect(rewriteForAdmission("bash -c 'encoder -b a; npx tsc'", both)?.queued).toEqual([
    { resource: "build", durable: false },
  ]);
  expect(checks("argv=(npx tsc); declare -p argv")).toBeUndefined();
  expect(checks("$(npm bin)/tsc --noEmit")).toBeUndefined();
});

describe("tool input shapes", () => {
  test("string cmd keeps other fields", () => {
    const out = admissionRewriteForTool("exec_command", { cmd: "npx tsc", workdir: "/w" }, CHECKS);
    expect(out?.updatedInput.workdir).toBe("/w");
    expect(String(out?.updatedInput.cmd)).toStartWith("HS --label ");
  });

  test("argv with a shell -c script rewrites only the script", () => {
    const out = admissionRewriteForTool(
      "functions.shell",
      JSON.stringify({ command: ["bash", "-lc", "bun run build"] }),
      CHECKS,
    );
    const argv = out?.updatedInput.command as string[];
    expect(argv.slice(0, 2)).toEqual(["bash", "-lc"]);
    expect(argv[2]?.endsWith(" -- bun run build")).toBe(true);
  });

  test("a plain argv becomes a bash -c script", () => {
    const out = admissionRewriteForTool("shell", { command: ["npx", "tsc", "-p", "."] }, CHECKS);
    expect(out?.updatedInput.command).toEqual([
      "bash",
      "-c",
      "HS --label 'agent: npx tsc -p .' -- npx tsc -p .",
    ]);
  });

  test("non-shell tools and light commands are untouched", () => {
    expect(admissionRewriteForTool("Edit", { command: "npx tsc" }, CHECKS)).toBeNull();
    expect(admissionRewriteForTool("Bash", { command: "ls" }, CHECKS)).toBeNull();
    expect(admissionRewriteForTool("Bash", "not json", CHECKS)).toBeNull();
  });
});

describe("hook output", () => {
  const base = { resource: "build", bin: "harn", platform: "linux", projectRoot: "/repo" };

  test("Claude Code: updatedInput, no decision, raised timeout, context note", () => {
    const out = admissionHookOutput({
      ...base,
      adapter: "claude-code",
      toolName: "Bash",
      toolInput: { command: "npx tsc --noEmit -p .", description: "d" },
    });
    const hso = out?.hookSpecificOutput as Record<string, unknown>;
    const updated = hso.updatedInput as Record<string, unknown>;
    expect(hso.hookEventName).toBe("PreToolUse");
    expect(hso.permissionDecision).toBeUndefined();
    expect(updated.command).toBe(
      "harn admission run --resource build --project-root /repo --label 'agent: npx tsc --noEmit -p .' -- npx tsc --noEmit -p .",
    );
    expect(updated.description).toBe("d");
    expect(updated.timeout).toBe(BASH_TIMEOUT_MAX_MS);
    expect(String(hso.additionalContext)).toContain("harn admission status --resource build");
  });

  test("Claude Code keeps a background run's timeout untouched", () => {
    const out = admissionHookOutput({
      ...base,
      adapter: "claude-code",
      toolName: "Bash",
      toolInput: { command: "bun test", run_in_background: true },
    });
    const hso = out?.hookSpecificOutput as Record<string, unknown>;
    expect((hso.updatedInput as Record<string, unknown>).timeout).toBeUndefined();
  });

  test("Codex: allow beside updatedInput, no timeout or context", () => {
    const out = admissionHookOutput({
      ...base,
      adapter: "codex",
      toolName: "exec_command",
      toolInput: { cmd: "npx tsc", workdir: "/w" },
    });
    const hso = out?.hookSpecificOutput as Record<string, unknown>;
    const updated = hso.updatedInput as Record<string, unknown>;
    expect(hso.permissionDecision).toBe("allow");
    expect(updated.workdir).toBe("/w");
    expect(updated.timeout).toBeUndefined();
    expect(hso.additionalContext).toBeUndefined();
  });

  test("Antigravity: allow + overwrite CommandLine", () => {
    const out = admissionHookOutput({
      ...base,
      adapter: "antigravity",
      toolName: "Bash",
      toolInput: { CommandLine: "npx tsc --noEmit", command: "npx tsc --noEmit" },
    });
    expect(out?.decision).toBe("allow");
    const overwrite = out?.overwrite as Record<string, unknown>;
    expect(String(overwrite.CommandLine)).toStartWith("harn admission run --resource build ");
    expect(String(overwrite.CommandLine)).toContain("npx tsc --noEmit");
  });

  test("a program runs as a job, and the note says what outlives the shell", () => {
    const run = (command: string) =>
      admissionHookOutput({
        ...base,
        programs: [ENCODER],
        adapter: "claude-code",
        toolName: "Bash",
        toolInput: { command, run_in_background: true },
      })?.hookSpecificOutput as Record<string, unknown>;
    const job = run("encoder -b a");
    expect((job.updatedInput as Record<string, unknown>).command).toBe(
      "harn admission run --durable --resource media --project-root /repo --label 'agent: encoder -b a' -- encoder -b a",
    );
    expect(String(job.additionalContext)).toContain("do not start it again");
    expect(String(job.additionalContext)).toContain("harn admission attach <job-dir>");
    const piped = run("cat a | encoder -b -");
    expect(String(piped.additionalContext)).not.toContain("do not start it again");
    expect(run("encoder --version")).toBeUndefined();
  });

  test("native Windows: Git Bash is rewritten and runs the command itself", () => {
    const run = (input: Partial<Parameters<typeof admissionHookOutput>[0]>) =>
      admissionHookOutput({
        ...base,
        platform: "win32",
        projectRoot: "C:\\repo",
        cwd: "C:\\repo",
        adapter: "claude-code",
        toolName: "Bash",
        toolInput: { command: "npx tsc --noEmit" },
        ...input,
      })?.hookSpecificOutput as { updatedInput: Record<string, unknown> } | undefined;
    expect(run({})?.updatedInput.command).toBe(
      "harn admission run --resource build --project-root 'C:\\repo' --label 'agent: npx tsc --noEmit' " +
        `-- "$BASH" -c '"$@"; exit $?' bash npx tsc --noEmit`,
    );
    // The bin is not on the shell's PATH, or the shell may be PowerShell.
    expect(run({ binAvailable: false })).toBeUndefined();
    expect(run({ toolName: "PowerShell" })).toBeUndefined();
    expect(run({ adapter: "antigravity" })).toBeUndefined();
    const codex = { adapter: "codex", toolName: "shell" };
    expect(run({ ...codex, toolInput: { command: ["npx", "tsc"] } })).toBeUndefined();
    expect(
      run({ ...codex, toolInput: { command: ["powershell.exe", "-Command", "npx tsc"] } }),
    ).toBeUndefined();
    const named = run({ ...codex, toolInput: { command: ["bash.exe", "-lc", "npx tsc"] } });
    expect((named?.updatedInput.command as string[])[2]).toStartWith("harn admission run ");
  });

  test("passes through when skipped, on other adapters, or for a Windows shell seen from Linux", () => {
    const heavy = { toolName: "Bash", toolInput: { command: "npx tsc --noEmit" } };
    expect(
      admissionHookOutput({ ...base, ...heavy, adapter: "claude-code", skip: true }),
    ).toBeNull();
    expect(admissionHookOutput({ ...base, ...heavy, adapter: "cursor" })).toBeNull();
    expect(admissionHookOutput({ ...base, ...heavy, adapter: "opencode" })).toBeNull();
    expect(
      admissionHookOutput({ ...base, ...heavy, adapter: "codex", platform: "win32" }),
    ).toBeNull();
    expect(
      admissionHookOutput({ ...base, ...heavy, adapter: "codex", cwd: "\\\\wsl.localhost\\x" }),
    ).toBeNull();
    expect(
      admissionHookOutput({ ...base, ...heavy, adapter: "codex", cwd: "C:\\repo" }),
    ).toBeNull();
  });

  test("a bin name that needs quoting is quoted", () => {
    const out = admissionHookOutput({
      ...base,
      bin: "my cli",
      adapter: "codex",
      toolName: "exec_command",
      toolInput: { cmd: "bun test" },
    });
    const hso = out?.hookSpecificOutput as Record<string, unknown>;
    expect(String((hso.updatedInput as Record<string, unknown>).cmd)).toStartWith(
      "'my cli' admission run --resource build ",
    );
  });
});

describe("rewritten command execution", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
  });

  // The stub is a bash script standing in for the bin; the next test uses the real one.
  test.skipIf(process.platform === "win32")(
    "a stub wrapper keeps cd, pipes, and the exit code",
    () => {
      const root = mkdtempSync(join(tmpdir(), "shell-admission-"));
      roots.push(root);
      const bin = join(root, "fakebin");
      mkdirSync(bin);
      mkdirSync(join(root, "sub"));
      const log = join(root, "slot.log");
      const stub = join(bin, "slot");
      writeFileSync(
        stub,
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$SLOT_LOG"\n' +
          'while [ "$1" != "--" ]; do shift; done; shift\nHELD=1 exec "$@"\n',
      );
      chmodSync(stub, 0o755);
      writeFileSync(join(bin, "npx"), '#!/usr/bin/env bash\necho "ran $* held=$HELD"; exit 3\n');
      chmodSync(join(bin, "npx"), 0o755);
      const command = rewriteForAdmission(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
        "cd sub && npx tsc --noEmit -p . | tr a-z A-Z; echo rc=${PIPESTATUS[0]} dir=${PWD##*/}",
        { resource: "build", wrapper: () => stub },
      );
      expect(command).not.toBeNull();
      const out = spawnSync("bash", ["-c", command?.command as string], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SLOT_LOG: log },
      });
      expect(out.stdout).toBe("RAN TSC --NOEMIT -P . HELD=1\nrc=3 dir=sub\n");
      expect(readFileSync(log, "utf8")).toBe(
        "--label agent: npx tsc --noEmit -p . -- npx tsc --noEmit -p .\n",
      );
    },
  );

  const WIN = process.platform === "win32";
  const BASH = WIN ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash";

  /** A project, a queue and a PATH of its own, with the real CLI as `harn` and a fake encoder. */
  function project() {
    const root = mkdtempSync(join(tmpdir(), "shell-admission-"));
    roots.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    mkdirSync(join(root, ".harnery"));
    writeFileSync(join(root, ".harnery", "config.jsonc"), "{}");
    const posix = (path: string): string => path.replaceAll("\\", "/");
    const script = (name: string, body: string): void => {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    const cli = resolve(import.meta.dir, "../../cli.ts");
    script("harn", `exec "${posix(process.execPath)}" "${posix(cli)}" "$@"`);
    script(
      "encoder",
      `echo "{\\"args\\":\\"$*\\",\\"held\\":\\"$HARNERY_ADMISSION_HELD\\"}"; echo progress >&2\n` +
        `if [ "$2" = slow ]; then sleep 3; echo finished; fi; exit 7`,
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      HARNERY_ADMISSION_DIR: join(root, "queue"),
      HARNERY_JOBS_DIR: join(root, "jobs"),
    };
    delete env.HARNERY_ADMISSION_HELD;
    delete env.HARNERY_ADMISSION_SKIP;
    const rewrite = (command: string): string => {
      const out = admissionHookOutput({
        adapter: "claude-code",
        bin: "harn",
        programs: [ENCODER],
        projectRoot: root,
        cwd: root,
        platform: process.platform,
        toolName: "Bash",
        toolInput: { command },
      })?.hookSpecificOutput as { updatedInput: { command: string } } | undefined;
      return out?.updatedInput.command ?? command;
    };
    return { root, env, rewrite };
  }

  test.skipIf(WIN && !existsSync(BASH))(
    "the real CLI keeps the program's stdout clean, its exit code, and the skip prefix",
    () => {
      const { root, env, rewrite } = project();
      const run = (command: string) =>
        spawnSync(BASH, ["-c", command], { cwd: root, encoding: "utf8", env });
      const queued = run(rewrite(`E=encoder; "$E" -b 'a b' '$x' > out.json; echo "rc=$?"`));
      expect(queued.stdout).toBe("rc=7\n");
      expect(readFileSync(join(root, "out.json"), "utf8")).toBe(
        '{"args":"-b a b $x","held":"media"}\n',
      );
      expect(queued.stderr).toContain("progress\n");
      expect(queued.stderr).toContain("harn admission attach");

      const skip = "HARNERY_ADMISSION_SKIP=1 encoder -b a";
      expect(rewrite(skip)).toBe(skip);
      const direct = run(skip);
      expect(direct.stdout).toBe('{"args":"-b a","held":""}\n');
      expect(direct.status).toBe(7);
      // The variable also works on the far side of a rewrite.
      const late = run(`export HARNERY_ADMISSION_SKIP=1; ${rewrite("encoder -b a")}`);
      expect(late.stdout).toBe('{"args":"-b a","held":""}\n');
      expect(late.status).toBe(7);
    },
    30_000,
  );

  // On Windows a tree kill does not reach the client through Git Bash, so this cannot
  // stop it there; admission-durable.test.ts loses a client on every platform.
  test.skipIf(WIN)(
    "when the shell is killed first, its log names the job and the job finishes",
    async () => {
      const { root, env, rewrite } = project();
      const log = join(root, "run.log");
      const shell = spawn(BASH, ["-c", `${rewrite("encoder -b slow")} > run.log 2>&1; true`], {
        cwd: root,
        env,
        detached: true,
        stdio: "ignore",
      });
      const until = async (ready: () => boolean): Promise<void> => {
        const end = Date.now() + 15_000;
        while (!ready() && Date.now() < end) await Bun.sleep(50);
        expect(ready()).toBe(true);
      };
      await until(() => existsSync(log) && readFileSync(log, "utf8").includes('"held":"media"'));
      process.kill(-(shell.pid as number), "SIGKILL");
      const text = readFileSync(log, "utf8");
      expect(text).not.toContain("finished");
      expect(text).toContain("harn admission attach");
      const jobs = join(root, "jobs", "jobs");
      const job = join(jobs, readdirSync(jobs)[0] as string);
      const status = () => JSON.parse(readFileSync(join(job, "status.json"), "utf8"));
      await until(() => {
        try {
          return status().state === "completed";
        } catch {
          return false;
        }
      });
      expect(status().exit_code).toBe(7);
      expect(readFileSync(join(job, "stdout.log"), "utf8")).toEndWith("finished\n");
    },
    40_000,
  );
});
