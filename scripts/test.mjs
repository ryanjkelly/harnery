#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const dashboardRoot = join(repoRoot, "web");

// Playwright keeps process-wide browser transport state. Running these files
// after the large unit/integration graph in the same Bun process eventually
// stalls Chromium startup, even when launches are serialized. Keep the
// stateful browser partition in a fresh process without dropping any tests.
const browserFiles = new Set([
  "src/lib/browser/identity.test.ts",
  "src/lib/browser/navigation-pace.test.ts",
  "src/lib/browser/client-capture.test.ts",
  "src/lib/browser/netscape-cookies.test.ts",
  "src/lib/browser/handoff-page.test.ts",
  "src/lib/browser/handoff-viewer.test.ts",
  "src/lib/browser/session-browser.test.ts",
  "src/lib/browser/session-control.test.ts",
  "tests/e2e/browse-accessibility.test.ts",
  "tests/e2e/browse-asserts.test.ts",
  "tests/e2e/browse-collect.test.ts",
  "tests/e2e/browse-content-checks.test.ts",
  "tests/e2e/browse-critique.test.ts",
  "tests/e2e/browse-layout-lint.test.ts",
  "tests/e2e/browse-qa-plan.test.ts",
  "tests/e2e/browse-session.test.ts",
  "tests/e2e/browse-tiling-lab.test.ts",
]);

// These files either own a long-lived fixture process or repeatedly resize and
// evaluate a live page. Browser state left by earlier files can stall later
// Playwright operations even when Bun runs tests serially. Give them fresh Bun
// processes so each suite starts with clean browser transport state.
const browserProcessFiles = new Set([
  "src/lib/browser/identity.test.ts",
  "src/lib/browser/navigation-pace.test.ts",
  "src/lib/browser/client-capture.test.ts",
  "src/lib/browser/handoff-page.test.ts",
  "src/lib/browser/handoff-viewer.test.ts",
  "src/lib/browser/session-browser.test.ts",
  "tests/e2e/browse-collect.test.ts",
  "tests/e2e/browse-layout-lint.test.ts",
  "tests/e2e/browse-session.test.ts",
]);

// Browser-backed checks can spend several seconds waiting for Chromium on a
// shared CI runner. Give this isolated partition enough room to finish real
// browser work.
const browserTestArgs = ["--max-concurrency", "1", "--timeout", "15000"];
// Core includes large ledger fixtures and durable filesystem transactions.
// This is a hang guard for shared runners, not an operation latency assertion.
const coreTestArgs = ["--timeout", "15000"];
// Workflow integration creates and finalizes real child ledgers and worktrees.
// Shared-machine filesystem latency can exceed Bun's five-second unit default;
// use the same bounded allowance as browser integration, not a product deadline.
const workflowTestArgs = ["--timeout", "15000"];
// The recorder partition drives durable recovery boundaries and real
// filesystem transactions rather than in-memory units. On a shared machine one
// of those boundaries can pass Bun's five-second unit default while the code
// under test is healthy, so it gets the same bounded allowance as the browser
// and workflow partitions. This is wall-clock room for a loaded host, not a
// product deadline.
const recorderTestArgs = ["--timeout", "15000"];
const openClawPluginTestArgs = ["--timeout", "30000"];
const partitionTimings = [];

// These suites repeatedly start workflow subprocesses. Give each lifecycle its
// own process so a timed-out operation cannot leak into the other suite's
// cleanup. Retain every test and its assertions.
const workflowProcessFiles = new Set(["src/core/run/engine.test.ts"]);

// The complete suite has several intentionally process-heavy families. Keep
// them separate from ordinary unit tests so the timing summary identifies the
// source of a slowdown instead of reporting one opaque core bucket.
const namedCorePartitions = [
  // Hook routing repeatedly starts native adapter processes. Give its fixtures
  // a fresh process without changing callback deadlines or assertions.
  {
    label: "hook CLI routing test partition",
    matches: (file) => file === "src/core/hooks/cli.v3-routing.test.ts",
    extraArgs: coreTestArgs,
  },
  {
    label: "OpenClaw plugin test partition",
    matches: (file) => file.startsWith("openclaw-plugin/test/"),
    extraArgs: openClawPluginTestArgs,
  },
  {
    label: "OpenCode plugin test partition",
    matches: (file) => file.startsWith("opencode-plugin/test/"),
    extraArgs: [],
  },
  {
    label: "CLI integration test partition",
    matches: (file) => file.startsWith("tests/integration/"),
    extraArgs: [],
  },
  {
    label: "workflow test partition",
    matches: (file) => file.startsWith("src/core/run/"),
    extraArgs: workflowTestArgs,
  },
  {
    // The lease lock races real child processes over the filesystem, so it
    // keeps the bounded allowance it had beside the run engine.
    label: "lease lock test partition",
    matches: (file) => file === "src/core/storage/no-clobber-lease.test.ts",
    extraArgs: workflowTestArgs,
  },
  {
    label: "event recorder test partition",
    matches: (file) => file.startsWith("src/core/events/v3/producers/"),
    extraArgs: recorderTestArgs,
  },
];

function formatDuration(durationMs) {
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 10_000) return `${(durationMs / 1_000).toFixed(2)}s`;
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

/**
 * Warn when a second copy of this suite is already running on the machine.
 *
 * Two full runs in one checkout compete for processor, disk, and file handles,
 * and the timing-sensitive partitions then fail in ways that look like product
 * defects. Naming the other run turns an afternoon of chasing a phantom flake
 * into one line of context. Advisory only: a developer may have a good reason
 * to run two suites, and a machine without `pgrep` simply gets no warning.
 */
function warnOnConcurrentSuite() {
  try {
    const found = spawnSync("pgrep", ["-f", "scripts/test.mjs"], { encoding: "utf8" });
    if (found.error || typeof found.stdout !== "string") return;
    const mine = new Set([process.pid, process.ppid]);
    const others = found.stdout
      .split("\n")
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((pid) => Number.isInteger(pid) && !mine.has(pid));
    if (others.length === 0) return;
    process.stdout.write(
      `\n!!! another test suite is already running on this machine (pid ${others.join(", ")}).\n` +
        "!!! Timing-sensitive partitions can fail spuriously while both runs compete.\n",
    );
  } catch {
    /* advisory only */
  }
}

function discoverTests(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") return [];
      return discoverTests(path);
    }
    if (!entry.isFile() || !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) return [];
    return [relative(repoRoot, path).split(sep).join("/")];
  });
}

// --keep-going runs every partition and fails at the end, so one run lists
// every failing partition instead of stopping at the first.
const keepGoing = process.argv.includes("--keep-going");
const failedPartitions = [];

function run({ label, files, extraArgs = [], cwd = repoRoot, wholeSuite = false }) {
  if (wholeSuite && !existsSync(join(cwd, "node_modules"))) {
    process.stdout.write(
      `=== ${label} skipped: web/node_modules is missing; run \`cd web && bun install\` to enable it. ===\n`,
    );
    partitionTimings.push({ label, files: files.length, durationMs: 0, skipped: true });
    return;
  }
  process.stdout.write(`\n=== ${label} (${files.length} files) ===\n`);
  const startedAt = performance.now();
  const result = spawnSync(process.execPath, ["test", ...(wholeSuite ? [] : files), ...extraArgs], {
    cwd,
    stdio: "inherit",
    windowsHide: true,
    // Page loads are human-paced by default (ADR 0184). Tests that reach a
    // real site must not sleep between loads or write the operator's ledger.
    // Pace tests build their own policy, so this pin does not affect them.
    env: { ...process.env, HARNERY_PACE: process.env.HARNERY_PACE ?? "off" },
  });
  const durationMs = performance.now() - startedAt;
  const outcome = result.status === 0 ? "passed" : "failed";
  partitionTimings.push({ label, files: files.length, durationMs });
  process.stdout.write(
    `=== ${label} ${outcome} in ${formatDuration(durationMs)} (${files.length} files) ===\n`,
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (!keepGoing) process.exit(result.status ?? 1);
    failedPartitions.push(label);
  }
}

const allFiles = [
  ...discoverTests(join(repoRoot, "src")),
  ...discoverTests(join(repoRoot, "tests")),
  ...discoverTests(join(repoRoot, "openclaw-plugin", "test")),
  ...discoverTests(join(repoRoot, "opencode-plugin", "test")),
].sort();
const nonBrowserFiles = allFiles.filter((file) => !browserFiles.has(file));
const namedCoreFiles = namedCorePartitions
  .map((partition) => ({
    ...partition,
    files: nonBrowserFiles.filter(
      (file) => partition.matches(file) && !workflowProcessFiles.has(file),
    ),
  }))
  .filter((partition) => partition.files.length > 0);
const coreFiles = nonBrowserFiles.filter(
  (file) => !namedCorePartitions.some((partition) => partition.matches(file)),
);
const isolatedBrowserFiles = allFiles.filter(
  (file) => browserFiles.has(file) && !browserProcessFiles.has(file),
);
const isolatedBrowserProcessFiles = allFiles.filter((file) => browserProcessFiles.has(file));

if (isolatedBrowserFiles.length + isolatedBrowserProcessFiles.length !== browserFiles.size) {
  const found = new Set([...isolatedBrowserFiles, ...isolatedBrowserProcessFiles]);
  const missing = [...browserFiles].filter((file) => !found.has(file));
  throw new Error(`browser test partition is stale; missing: ${missing.join(", ")}`);
}

const partitionPlan = [
  {
    label: "dashboard test partition",
    files: discoverTests(dashboardRoot),
    extraArgs: recorderTestArgs,
    cwd: dashboardRoot,
    wholeSuite: true,
  },
  ...isolatedBrowserProcessFiles.map((file) => ({
    label: `browser process partition: ${file}`,
    files: [file],
    extraArgs: browserTestArgs,
  })),
  { label: "browser test partition", files: isolatedBrowserFiles, extraArgs: browserTestArgs },
  ...allFiles
    .filter((file) => workflowProcessFiles.has(file))
    .map((file) => ({
      label: `workflow process partition: ${file}`,
      files: [file],
      extraArgs: workflowTestArgs,
    })),
  ...namedCoreFiles,
  { label: "core test partition", files: coreFiles, extraArgs: coreTestArgs },
];

if (process.argv.includes("--list")) {
  for (const partition of partitionPlan) {
    process.stdout.write(`${partition.label}: ${partition.files.length} files\n`);
  }
  process.exit(0);
}

warnOnConcurrentSuite();

for (const partition of partitionPlan) {
  run(partition);
}

process.stdout.write("\n=== Test partition timings (slowest first) ===\n");
for (const timing of partitionTimings.toSorted((a, b) => b.durationMs - a.durationMs)) {
  process.stdout.write(
    `- ${timing.label}: ${timing.skipped ? "skipped" : formatDuration(timing.durationMs)} (${timing.files} files)\n`,
  );
}

if (failedPartitions.length > 0) {
  process.stdout.write("\n=== Failed partitions ===\n");
  for (const label of failedPartitions) process.stdout.write(`- ${label}\n`);
  process.exit(1);
}
