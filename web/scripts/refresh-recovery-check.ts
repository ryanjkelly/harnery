/**
 * bun run check:refresh-recovery   (in web/, after `bun run build`)
 *
 * Checks in a real browser that a failed live refresh never moves the reader.
 * Unit tests cannot: the behaviour depends on how Next falls back when a
 * refresh request fails, so run this after upgrading Next.
 *
 * Starts the built dashboard on a free port against a throwaway project with
 * made-up accounts, scrolls the Usage page, then breaks one refresh in each way
 * seen in practice. Exits 1 if the page moves, or stops updating afterwards.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Page, type Route } from "playwright";

const WEB = path.resolve(import.meta.dir, "..");
const READ_ERROR = "simulated read failure";
const REFRESH = /\/usage\?_rsc/;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const project = mkdtempSync(path.join(tmpdir(), "harnery-refresh-check-"));
const failRead = path.join(project, "fail-read");
const snapshot = path.join(project, ".harnery", "supervisor", "snapshot.json");

function writeProject(): void {
  const now = Date.now();
  const accounts = Array.from({ length: 8 }, (_, index) => ({
    id: `account-${index}`,
    email: `account-${index}@example.com`,
    org: null,
    plan: "pro",
    rateLimitTier: null,
    loggedIn: true,
    authExpiresAt: null,
    stores: [],
    source: "direct",
    sourceDetail: null,
    stale: false,
    asOf: null,
    quota: [
      {
        window: "weekly",
        usedPercent: 10 * index,
        resetsAt: new Date(now + 3 * 86_400_000).toISOString(),
      },
    ],
    usage: null,
    spend: null,
    credits: null,
    resets: [],
    notes: [],
  }));
  const tool = {
    tool: "codex",
    installed: true,
    loggedIn: true,
    account: null,
    plan: null,
    rateLimitTier: null,
    authExpiresAt: null,
    sessions: null,
    lastActivity: null,
    quota: null,
    tokensUsed: null,
    api: null,
    usage: null,
    spend: null,
    accounts,
    notes: [],
  };
  const report = {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    windowDays: null,
    tools: [tool],
  };
  const bin = path.join(project, "bin");
  mkdirSync(path.dirname(snapshot), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(project, "report.json"), JSON.stringify(report));
  writeFileSync(
    path.join(bin, "harn"),
    `#!/bin/sh\nif [ -f "${failRead}" ]; then echo "${READ_ERROR}" >&2; exit 1; fi\ncat "${project}/report.json"\n`,
  );
  chmodSync(path.join(bin, "harn"), 0o755);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

let server: ChildProcess | undefined;
async function startServer(port: number): Promise<void> {
  server = spawn(
    "node",
    ["node_modules/next/dist/bin/next", "start", "-p", String(port), "-H", "127.0.0.1"],
    { cwd: WEB, env: { ...process.env, HARNERY_COORD_ROOT: project }, stdio: "ignore" },
  );
  for (let attempt = 0; attempt < 150; attempt++) {
    const ok = await fetch(`http://localhost:${port}/usage`).then(
      (response) => response.ok,
      () => false,
    );
    if (ok) return;
    await sleep(200);
  }
  throw new Error("The dashboard did not start. Run `bun run build` first.");
}
async function stopServer(): Promise<void> {
  const running = server;
  server = undefined;
  if (!running || running.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    running.once("exit", () => resolve());
    running.kill("SIGKILL");
  });
}

interface View {
  y: number;
  loadedAt: number;
  accounts: number;
  readError: boolean;
}
const view = (page: Page): Promise<View | null> =>
  page
    .evaluate(
      (readError) => ({
        y: Math.round(scrollY),
        loadedAt: performance.timeOrigin,
        accounts: document.body.innerText.match(/@example\.com/g)?.length ?? 0,
        readError: document.body.innerText.includes(readError),
      }),
      READ_ERROR,
    )
    // Reading during a page load throws; the next read answers.
    .catch(() => null);

async function until(page: Page, done: (seen: View) => boolean, ms = 30_000): Promise<View | null> {
  const deadline = Date.now() + ms;
  let seen = await view(page);
  while (Date.now() < deadline && !(seen && done(seen))) {
    await sleep(100);
    seen = await view(page);
  }
  return seen;
}

const stillUpdates = (page: Page): Promise<boolean> =>
  page
    .waitForResponse((response) => REFRESH.test(response.url()) && response.ok(), {
      timeout: 30_000,
    })
    .then(
      () => true,
      () => false,
    );

let failures = 0;
function report(label: string, ok: boolean, detail: unknown): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "pass" : "FAIL"}  ${label}${ok ? "" : `  ${JSON.stringify(detail)}`}`);
}

writeProject();
let beats = 0;
// The dashboard refreshes when this file changes.
const heartbeat = setInterval(
  () => writeFileSync(snapshot, `{}${" ".repeat(++beats % 50)}`),
  1_500,
);
const browser = await chromium.launch();
try {
  const port = await freePort();
  await startServer(port);

  const open = async (hash = ""): Promise<{ page: Page; before: View }> => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 600 } });
    await page.goto(`http://localhost:${port}/usage${hash}`);
    await page.waitForTimeout(1_000);
    await page.mouse.move(600, 300);
    await page.mouse.wheel(0, 200);
    await page.waitForTimeout(500);
    const before = await view(page);
    if (!before || before.y === 0) throw new Error("The Usage page did not scroll.");
    return { page, before };
  };
  const breakOnce = (page: Page, fault: (route: Route) => Promise<void>) => {
    let broken = false;
    return page.route(REFRESH, (route) => {
      if (broken) return route.continue();
      broken = true;
      return fault(route);
    });
  };

  const faults: Array<[label: string, fault: (route: Route) => Promise<void>, hash?: string]> = [
    ["connection reset", (route) => route.abort("connectionreset")],
    ["server error", (route) => route.fulfill({ status: 500, body: "error" })],
    [
      "dashboard rebuilt since the page loaded",
      async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace(/"b":"[^"]+"/, '"b":"another-build"');
        await route.fulfill({ response, body });
      },
    ],
    ["connection reset, #fragment address", (route) => route.abort("connectionreset"), "#x"],
  ];
  await Promise.all(
    faults.map(async ([label, fault, hash]) => {
      const { page, before } = await open(hash);
      await breakOnce(page, fault);
      let top = before.y;
      const after = await until(page, (seen) => {
        top = Math.min(top, seen.y);
        return seen.loadedAt !== before.loadedAt;
      });
      const updates = await stillUpdates(page);
      const settled = await view(page);
      const reloaded = after !== null && after.loadedAt !== before.loadedAt;
      report(label, reloaded && top === before.y && settled?.y === before.y && updates, {
        before,
        settled,
        top,
        reloaded,
        updates,
      });
      await page.close();
    }),
  );

  {
    const { page, before } = await open();
    writeFileSync(failRead, "");
    const during = await until(page, (seen) => seen.readError);
    report(
      "usage figures unreadable: last good board stays",
      !!during?.readError && during.accounts === before.accounts && during.y >= before.y,
      { before, during },
    );
    rmSync(failRead);
    const after = await until(page, (seen) => !seen.readError);
    report("usage figures readable again", after?.readError === false && after.y === before.y, {
      before,
      after,
    });
    await page.close();
  }

  {
    const { page, before } = await open();
    let stopped = false;
    await breakOnce(page, async (route) => {
      await stopServer();
      stopped = true;
      await route.abort("connectionrefused");
    });
    while (!stopped) await sleep(100);
    // Long enough for the live signal to give up on its stream and start polling.
    await sleep(14_000);
    const during = await view(page);
    report(
      "server down: the page stays on screen",
      during?.y === before.y && during.accounts === before.accounts,
      { before, during },
    );
    await startServer(port);
    const after = await until(page, (seen) => seen.loadedAt !== before.loadedAt);
    const updates = await stillUpdates(page);
    report(
      "server back: reloads in place",
      after !== null && after.loadedAt !== before.loadedAt && after.y === before.y && updates,
      { before, after, updates },
    );
    await page.close();
  }
} finally {
  clearInterval(heartbeat);
  await browser.close();
  await stopServer();
  if (existsSync(project)) rmSync(project, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : "All passed");
process.exit(failures ? 1 : 0);
