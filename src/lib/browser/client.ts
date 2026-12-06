import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import axe from "axe-core";
import {
  type BrowserContext,
  type CDPSession,
  type ConsoleMessage,
  chromium,
  type Locator,
  type Page,
  type Cookie as PWCookie,
  type Request,
} from "playwright";
import {
  type CookieJar,
  CookieStoreParseError,
  type Cookie as JarCookie,
  violatesCookiePrefix,
} from "../cookies/index.ts";
import { PaceGate, pacePolicyFromEnv } from "../pace/index.ts";
import { type A11yCheckArgs, type A11yResult, buildA11yCheck } from "./a11y.js";
import { type AssertResult, type AssertSpec, buildAssertCheck } from "./asserts.js";
import { stitchPngRows } from "./capture-fidelity.js";
import {
  buildClearContentAnnotationsScript,
  buildContentAnnotateScript,
  buildContentChecks,
  type ContentAnnotationBox,
  type ContentChecksRequest,
  type ContentChecksResult,
} from "./content-checks.js";
import {
  buildClearLayoutLintAnnotationsScript,
  buildLayoutLintAnnotateScript,
  buildLayoutLintCheck,
  type LayoutLintRequest,
  type LayoutLintResult,
} from "./geometry.js";
import { browserIdentity, installDocumentIdentity } from "./identity.js";
import {
  AUTOMATION_DEFAULT_ARGS_TO_DROP,
  assertSandboxArgs,
  automationDisguiseArgs,
  browserSandboxEnabled,
  explainSandboxLaunchError,
} from "./launch-args.js";
import {
  buildClearLayoutAnnotationsScript,
  buildLayoutAnnotateScript,
  buildOverflowCheck,
  buildWidthCheck,
  type OverflowResult,
  type WidthResult,
} from "./layout.js";
import { isBenignNextRscAbort } from "./request-diagnostics.js";
import {
  buildClearRuntsAnnotationsScript,
  buildRuntsAnnotateScript,
  buildRuntsCheck,
  type RuntsResult,
} from "./runts.js";
import {
  buildStandaloneHtmlScript,
  DEFAULT_MAX_RESOURCE_BYTES,
  DEFAULT_MAX_TOTAL_RESOURCE_BYTES,
  type StandaloneHtmlResult,
} from "./standalone-html.js";
import {
  buildClearTargetSizeAnnotationsScript,
  buildTargetSizeAnnotateScript,
  buildTargetSizeCheck,
  type TargetSizeProfile,
  type TargetSizeResult,
} from "./target-size.js";
import {
  buildTextSizeSampler,
  DEFAULT_FIXED_FONT_PX,
  DEFAULT_STANDARD_FONT_PX,
  type TextScaleSource,
  type TextSizeSnapshot,
} from "./text-scale.js";
import {
  buildAnnotateScript,
  buildClearAnnotationsScript,
  buildVisibilityCheck,
  type CheckVisibilityOptions,
  type VisibilityResult,
} from "./visibility.js";

/**
 * Headless-Chromium wrapper for the `browse` command.
 *
 * Two persistence layers:
 *   1. Persistent profile (Playwright's `launchPersistentContext`) keeps
 *      browser state (localStorage, IndexedDB, login session) across runs.
 *   2. Optional cookie jar, shared with `fetch`/`cookies` so a session
 *      built up in one tool is visible to the others.
 *
 * Designed to be opened, used for one or more navigations, and closed.
 * It is not a long-lived service. For multi-step workflows, the caller drives
 * `navigate`/`click`/`fill` directly between `open()` and `close()`.
 */

export interface BrowserOptions {
  /** Persistent profile dir. Default `~/.cache/harnery/browser-profile/`. Created if missing. */
  profileDir?: string;
  /** Launch headed (visible window). Default false. */
  headed?: boolean;
  /** Cookie jar to seed/sync with. Pass `null` to skip jar entirely. */
  jar?: CookieJar | null;
  /** Viewport. Default 1280x800. */
  viewport?: { width: number; height: number } | null;
  /**
   * Device scale factor (DPR) for the context. Unset keeps Playwright's
   * default of 1, so screenshots are CSS-pixel sized. A higher value renders
   * every screenshot at that multiple (2 doubles both dimensions).
   */
  deviceScaleFactor?: number;
  /**
   * Emulated `prefers-color-scheme` for the context. Unset keeps Playwright's
   * default (light), byte-identical to prior behavior.
   */
  colorScheme?: "light" | "dark";
  /** Default navigation timeout in ms. Default 30000. */
  navigationTimeout?: number;
  /**
   * Max ms to wait for Chromium to start (`launchPersistentContext` timeout).
   * When unset, Playwright's default (30s) applies. Tests that need a faster
   * fail→retry loop should set this explicitly (e.g. 10_000).
   */
  launchTimeout?: number;
  /**
   * `wait_until` strategy for `navigate`. Default `"load"`.
   * Use `"domcontentloaded"` for sites with long-running analytics scripts
   * that never let `"load"` fire.
   */
  waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
  /**
   * If set, record network traffic to a HAR file at this absolute path.
   * The HAR is finalized when `close()` is called.
   */
  recordHarPath?: string;
  /**
   * Optional callback returning extra headers to attach to every request,
   * keyed by request URL. Consumers can inject extra HTTP headers per-URL
   * via this callback (e.g., a Cloudflare-bypass header for specific zones).
   */
  extraHeaders?: (url: string) => Record<string, string>;
  /**
   * Human-pace gate applied before every page load: `navigate`, `reload`, and
   * the session tab verbs. Unset resolves the default from the `HARNERY_PACE*`
   * environment (on, 3 to 9 seconds between loads of one site). `null`
   * disables pacing for this client.
   */
  pace?: PaceGate | null;
  /**
   * Extra Chromium command-line flags, passed through to Playwright's
   * `launchPersistentContext` `args`. Used for environment-specific
   * workarounds — most notably `--disable-gpu` for headed windows under
   * WSLg (see `./launch-args.ts`). Empty/undefined means Playwright's
   * defaults only.
   */
  launchArgs?: string[];
  /**
   * Playwright browser channel. `"chrome"` launches the operator's installed
   * Google Chrome instead of the bundled "Chrome for Testing" build. Unset or
   * `"chromium"` keeps the bundled browser.
   */
  channel?: "chrome" | "chrome-beta" | "msedge" | "chromium";
  /**
   * Drop Playwright's `--enable-automation` default and disable Blink's
   * AutomationControlled feature, so pages do not see `navigator.webdriver`,
   * the automation infobar, or the unsupported-flag banner. Headed sessions
   * set this; sites that screen for automation otherwise refuse clicks a
   * person makes in the window. The Chromium sandbox is on for every launch
   * regardless (see `browserSandboxEnabled`).
   */
  hideAutomation?: boolean;
  /**
   * User agent to present. Set by `browse` from `lib/browser/user-agent`
   * (never Linux, never HeadlessChrome). Applied both as the Playwright
   * context override and as `--user-agent` so workers and frames agree.
   * Unset keeps the browser's native string.
   */
  userAgent?: string;
  /** Authenticated browser proxy passed directly to Playwright. */
  proxy?: { server: string; username?: string; password?: string };
  /**
   * Inspect the live cookies of the browser context. Runs before each request
   * is sent, after each response, and once more at close. If it throws, the
   * request is cancelled, the context closes without saving cookies to the
   * jar, and the error is kept as `cookieGuardFault` for the caller to report.
   */
  cookieGuard?: CookieGuard;
}

export type CookieGuardPhase = "request" | "response" | "close";

export type CookieGuard = (
  cookies: readonly PWCookie[],
  event: { phase: CookieGuardPhase; url: string | null },
) => void | Promise<void>;

export interface NavigateResult {
  url: string;
  title: string;
  status: number | null;
}

export interface ConsoleEvent {
  type: string; // 'log' | 'error' | 'warning' | ...
  text: string;
  location?: { url: string; lineNumber?: number; columnNumber?: number };
}

export interface PageErrorEvent {
  message: string;
  stack?: string;
}

export interface FailedRequest {
  url: string;
  method: string;
  failure: string;
  resourceType: string;
  /** HTTP status for kind "http" entries; null for network-level failures. */
  status: number | null;
  /** "http" = request completed with a >=400 response; "network" = never completed (DNS, TLS, aborts, tunnel). */
  kind: "http" | "network";
  /** True when the entry is the main frame's document response — lets consumers
   *  distinguish an expected error-page status (a 404 route under test) from a
   *  broken subresource. */
  document?: boolean;
}

export interface Diagnostics {
  consoleEvents: ConsoleEvent[];
  consoleErrors: ConsoleEvent[];
  pageErrors: PageErrorEvent[];
  failedRequests: FailedRequest[];
  viewport: { width: number; height: number } | null;
}

export type BrowserSessionLocator =
  | { kind: "selector"; value: string; partial: boolean }
  | { kind: "role"; value: string; name?: string; partial: boolean }
  | { kind: "label"; value: string; partial: boolean }
  | { kind: "text"; value: string; partial: boolean };

export interface BrowserSessionStatus {
  phase: "ready";
  active_tab: number;
  tab_count: number;
  revision: number;
  navigation: BrowserSessionNavigation;
}

export type BrowserSessionNavigationType =
  | "navigate"
  | "reload"
  | "back_forward"
  | "prerender"
  | "unknown";

export interface BrowserSessionNavigation {
  /** Monotonic count of committed documents observed in this tab. */
  sequence: number;
  /** UTC time when the latest document reached DOMContentLoaded. */
  occurred_at: string | null;
  /** URL committed by the latest observed document navigation. */
  url: string;
  /** Browser Navigation Timing classification for the current document. */
  type: BrowserSessionNavigationType;
}

export interface BrowserSessionTab {
  index: number;
  title: string;
  url: string;
  active: boolean;
  revision: number;
  navigation: BrowserSessionNavigation;
}

export interface BrowserSessionControl {
  kind: string;
  name: string;
  attributes: Record<string, string | boolean>;
  has_value?: boolean;
}

export interface BrowserSessionInspection {
  active_tab: number;
  url: string;
  title: string;
  text: string;
  controls: BrowserSessionControl[];
  focus: BrowserSessionControl | null;
  revision: number;
  navigation: BrowserSessionNavigation;
  truncated: boolean;
}

export interface BrowserSessionScreenshot {
  path: string;
  width: number;
  height: number;
  revision: number;
}

export class BrowserSessionActionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BrowserSessionActionError";
  }
}

const DEFAULT_PROFILE = resolve(homedir(), ".cache", "harnery", "browser-profile");

// Bound how many Chromium processes SPAWN at the same moment. When many Browser
// instances open at once — a full test suite, a fan-out of browse calls — the
// simultaneous `child_process.spawn`s exhaust the OS's stdio-pipe/socket
// resources and Chromium launch dies with an unhandled ENOENT that a per-call
// retry can't catch. Serializing only the brief launch phase (never the
// browser's lifetime, so N browsers still run concurrently) removes the burst
// that causes it. The default stays at one because even a three-process burst
// can exhaust Bun/Playwright's IPC sockets under a full suite; callers with
// more headroom can opt into a higher value via HARNERY_MAX_BROWSER_LAUNCHES.
const MAX_CONCURRENT_LAUNCHES = Math.max(
  1,
  Number.parseInt(process.env.HARNERY_MAX_BROWSER_LAUNCHES ?? "1", 10) || 1,
);
let activeLaunches = 0;
const launchWaiters: Array<() => void> = [];

async function acquireLaunchSlot(): Promise<void> {
  if (activeLaunches < MAX_CONCURRENT_LAUNCHES) {
    activeLaunches++;
    return;
  }
  // Queue; the releaser transfers its slot to us (activeLaunches unchanged).
  await new Promise<void>((resolve) => launchWaiters.push(resolve));
}

function releaseLaunchSlot(): void {
  const next = launchWaiters.shift();
  if (next) {
    next();
  } else {
    activeLaunches = Math.max(0, activeLaunches - 1);
  }
}

export class Browser {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private pageIndexes = new Map<Page, number>();
  private pageRecency = new Map<Page, number>();
  private pageNavigations = new Map<Page, BrowserSessionNavigation>();
  private nextPageIndex = 0;
  private recencyClock = 0;
  private sessionRevision = 0;
  readonly profileDir: string;
  private consoleEvents: ConsoleEvent[] = [];
  private pageErrors: PageErrorEvent[] = [];
  private failedRequests: FailedRequest[] = [];
  private identityReady = new WeakMap<Page, Promise<void>>();
  /** CDP sessions that hold a text-scale override; detaching one would drop it. */
  private textScaleSessions = new WeakMap<Page, CDPSession>();

  constructor(private opts: BrowserOptions = {}) {
    this.profileDir = opts.profileDir ?? DEFAULT_PROFILE;
  }

  /** Lazy: caller-side helper to find the active page if mid-flow. */
  get currentPage(): Page {
    if (!this.page || this.page.isClosed()) this.selectMostRecentPage();
    if (!this.page) {
      throw new Error("Browser not opened. Call open() first.");
    }
    return this.page;
  }

  /**
   * Launch the context and wire up the first page. Factored out of `open()` so
   * the whole sequence — not just the launch — can be retried as a unit.
   */
  private async openOnce(): Promise<void> {
    const jarCookies = this.opts.jar?.list() ?? [];
    const launchIdentity = this.opts.userAgent ? browserIdentity(this.opts.userAgent) : undefined;
    const launchArgs = [
      ...new Set([
        ...(this.opts.headed && this.opts.viewport == null ? ["--window-size=1536,864"] : []),
        ...(this.opts.launchArgs ?? []),
        ...(this.opts.hideAutomation ? automationDisguiseArgs() : []),
        ...(this.opts.userAgent ? [`--user-agent=${this.opts.userAgent}`] : []),
      ]),
    ];

    const sandbox = browserSandboxEnabled();
    assertSandboxArgs(launchArgs, sandbox);

    // Hold a launch slot only across the spawn itself, not the browser's life.
    await acquireLaunchSlot();
    try {
      this.context = await chromium.launchPersistentContext(this.profileDir, {
        chromiumSandbox: sandbox,
        headless: !this.opts.headed,
        // Service-worker-owned navigations bypass Playwright request routes.
        ...(this.getPaceGate()?.policy.enabled ? { serviceWorkers: "block" as const } : {}),
        viewport:
          this.opts.viewport !== undefined
            ? this.opts.viewport
            : this.opts.headed
              ? null
              : { width: 1280, height: 800 },
        ...(this.opts.deviceScaleFactor !== undefined
          ? { deviceScaleFactor: this.opts.deviceScaleFactor }
          : {}),
        ...(this.opts.colorScheme ? { colorScheme: this.opts.colorScheme } : {}),
        ...(this.opts.userAgent ? { userAgent: this.opts.userAgent } : {}),
        ...(launchIdentity
          ? {
              extraHTTPHeaders: {
                "sec-ch-ua-platform": JSON.stringify(launchIdentity.userAgentMetadata.platform),
                "sec-ch-ua-mobile": "?0",
                "sec-ch-ua": launchIdentity.userAgentMetadata.brands
                  .map(
                    ({ brand, version }) => `${JSON.stringify(brand)};v=${JSON.stringify(version)}`,
                  )
                  .join(", "),
              },
            }
          : {}),
        ...(this.opts.launchTimeout !== undefined ? { timeout: this.opts.launchTimeout } : {}),
        ...(launchArgs.length > 0 ? { args: launchArgs } : {}),
        ...(this.opts.channel && this.opts.channel !== "chromium"
          ? { channel: this.opts.channel }
          : {}),
        ...(this.opts.hideAutomation
          ? { ignoreDefaultArgs: [...AUTOMATION_DEFAULT_ARGS_TO_DROP] }
          : {}),
        ...(this.opts.proxy ? { proxy: this.opts.proxy } : {}),
        ...(this.opts.recordHarPath
          ? { recordHar: { path: this.opts.recordHarPath, mode: "full" as const } }
          : {}),
      });
    } catch (error) {
      throw explainSandboxLaunchError(error, sandbox);
    } finally {
      releaseLaunchSlot();
    }
    this.context.setDefaultNavigationTimeout(this.opts.navigationTimeout ?? 30_000);
    const identity = this.opts.userAgent
      ? browserIdentity(this.opts.userAgent, this.context.browser()?.version())
      : undefined;
    if (identity) await this.context.addInitScript(installDocumentIdentity, identity);

    // The jar's domain field is the delivery rule: a dotless domain is
    // host-only, which Chromium honors for exactly that host. A cookie that
    // breaks its name prefix would make Chromium reject the whole batch, so
    // it is left out rather than aborting the session.
    const injectable = jarCookies.filter((cookie) => !violatesCookiePrefix(cookie));
    if (injectable.length > 0) {
      await this.context.addCookies(injectable.map(toPWCookie));
    }

    // Gate actual document requests, including links, forms, script navigation,
    // and the first request of a popup. Method-level waits miss those loads.
    // Redirect hops are part of the original load, not additional reservations.
    const headersCb = this.opts.extraHeaders;
    const cookieGuard = this.opts.cookieGuard;
    if (cookieGuard) {
      this.context.on("response", (response) => {
        void this.guardCookies("response", response.url()).catch(() => undefined);
      });
    }
    if (this.getPaceGate()?.policy.enabled || headersCb || this.opts.userAgent || cookieGuard) {
      await this.context.route("**/*", async (route, request) => {
        if (cookieGuard) {
          try {
            await this.guardCookies("request", request.url());
          } catch {
            await route.abort("failed").catch(() => undefined);
            return;
          }
        }
        let mainDocument = false;
        if (request.isNavigationRequest() && !request.redirectedFrom()) {
          try {
            mainDocument = request.frame() === request.frame().page().mainFrame();
          } catch {
            // A popup's first request can precede creation of its Page/Frame.
            mainDocument = true;
          }
        }
        if (mainDocument) {
          try {
            await this.getPaceGate()?.before(request.url());
          } catch {
            await route.abort("failed");
            return;
          }
        }
        const extra = { ...headersCb?.(request.url()) };
        // Popup request headers are already computed before its CDP session is
        // available. Keep negotiated hints consistent on that first request too.
        if (identity) {
          const metadata = identity.userAgentMetadata;
          extra["sec-ch-ua-platform"] = JSON.stringify(metadata.platform);
          extra["sec-ch-ua-mobile"] = "?0";
          extra["sec-ch-ua"] = metadata.brands
            .map(({ brand, version }) => `${JSON.stringify(brand)};v=${JSON.stringify(version)}`)
            .join(", ");
          for (const [header, value] of Object.entries({
            "sec-ch-ua-platform-version": metadata.platformVersion,
            "sec-ch-ua-arch": metadata.architecture,
            "sec-ch-ua-bitness": metadata.bitness,
          }))
            if (header in request.headers()) extra[header] = JSON.stringify(value);
        }
        if (Object.keys(extra).length === 0) return route.continue();
        const headers = { ...request.headers(), ...extra };
        return route.continue({ headers });
      });
    }

    const pages = this.context.pages();
    const firstPage = pages[0] ?? (await this.context.newPage());
    await Promise.all(this.context.pages().map((page) => this.preparePageIdentity(page)));
    for (const page of this.context.pages()) this.trackPage(page, page === firstPage);
    this.context.on("page", (page) => this.trackPage(page, true));
  }

  /**
   * Open the browser, retrying a few times on a transient startup failure.
   * Chromium occasionally fails to hand off its CDP port ("Failed to connect",
   * "Target closed") when many instances launch at once — a busy CI box or a
   * full test suite — and the failure can surface on the launch OR on a
   * follow-up call (addCookies, newPage) when the process dies right after
   * spawning. So the entire open sequence retries as a unit, tearing down any
   * half-built context between attempts. A genuinely broken config fails every
   * attempt and throws with the underlying message.
   */
  async open(): Promise<void> {
    if (this.context) return;
    mkdirSync(this.profileDir, { recursive: true });

    const maxAttempts = 3;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.openOnce();
        return;
      } catch (err) {
        lastErr = err;
        // Tear down a partial context + reset diagnostics collected on the
        // failed attempt, so the retry starts clean. (openOnce() reassigns
        // this.context, which TS can't see across the call, so re-widen.)
        const partial = this.context as BrowserContext | null;
        if (partial) {
          try {
            await partial.close();
          } catch {
            // ignore — the process is likely already gone
          }
        }
        this.context = null;
        this.page = null;
        this.pageIndexes.clear();
        this.pageRecency.clear();
        this.nextPageIndex = 0;
        this.recencyClock = 0;
        this.consoleEvents = [];
        this.pageErrors = [];
        this.failedRequests = [];
        if (err instanceof CookieStoreParseError) {
          throw new Error(`Failed to open browser during cookie-store load: ${err.message}`, {
            cause: err,
          });
        }
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 250));
        }
      }
    }
    throw new Error(
      `Failed to open browser after ${maxAttempts} attempts: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
  }

  /**
   * Hook console + pageerror + requestfailed events. Called on `open()`
   * before any navigation so we don't miss early-fired events.
   */
  private attachDiagnosticListeners(page: Page): void {
    page.on("console", (msg: ConsoleMessage) => {
      const loc = msg.location();
      this.consoleEvents.push({
        type: msg.type(),
        text: msg.text(),
        location: loc.url
          ? { url: loc.url, lineNumber: loc.lineNumber, columnNumber: loc.columnNumber }
          : undefined,
      });
    });
    page.on("pageerror", (err: Error) => {
      this.pageErrors.push({ message: err.message, stack: err.stack });
    });
    page.on("requestfailed", (req: Request) => {
      const failedRequest = {
        url: req.url(),
        method: req.method(),
        failure: req.failure()?.errorText ?? "unknown",
        resourceType: req.resourceType(),
      };
      if (isBenignNextRscAbort(failedRequest)) return;
      this.failedRequests.push({
        ...failedRequest,
        status: null,
        kind: "network",
      });
    });
    // HTTP-level failures: `requestfailed` only fires for requests that never
    // complete (DNS, TLS, aborts), so a script/stylesheet answered with a
    // 4xx/5xx would otherwise be invisible to failedRequests-based gates.
    page.on("response", (res) => {
      if (res.status() < 400) return;
      const req = res.request();
      this.failedRequests.push({
        url: res.url(),
        method: req.method(),
        failure: `HTTP ${res.status()}`,
        resourceType: req.resourceType(),
        status: res.status(),
        kind: "http",
        document: req.resourceType() === "document" && res.frame() === page.mainFrame(),
      });
    });
  }

  private trackPage(page: Page, makeActive: boolean): void {
    if (!this.pageIndexes.has(page)) {
      this.pageIndexes.set(page, this.nextPageIndex++);
      this.pageNavigations.set(page, {
        sequence: 0,
        occurred_at: null,
        url: page.url(),
        type: "unknown",
      });
      this.attachDiagnosticListeners(page);
      void this.preparePageIdentity(page).catch((error) => {
        if (!page.isClosed())
          this.pageErrors.push({ message: `Browser identity setup failed: ${String(error)}` });
      });
      page.on("domcontentloaded", () => this.recordDocumentNavigation(page));
      page.once("close", () => {
        this.pageRecency.delete(page);
        this.pageNavigations.delete(page);
        if (this.page === page) this.selectMostRecentPage();
      });
    }
    if (makeActive) this.setActivePage(page);
  }

  private preparePageIdentity(page: Page): Promise<void> {
    if (!this.opts.userAgent || !this.context) return Promise.resolve();
    let ready = this.identityReady.get(page);
    if (!ready) {
      const context = this.context;
      const userAgent = this.opts.userAgent;
      ready = (async () => {
        const identity = browserIdentity(userAgent, context.browser()?.version());
        if (!identity) return;
        const session = await context.newCDPSession(page);
        await session.send("Emulation.setUserAgentOverride", identity);
      })();
      this.identityReady.set(page, ready);
    }
    return ready;
  }

  private setActivePage(page: Page): void {
    if (page.isClosed()) return;
    this.page = page;
    this.pageRecency.set(page, ++this.recencyClock);
  }

  private recordDocumentNavigation(page: Page): void {
    if (page.isClosed()) return;
    const previous = this.pageNavigations.get(page);
    this.pageNavigations.set(page, {
      sequence: (previous?.sequence ?? 0) + 1,
      occurred_at: new Date().toISOString(),
      url: page.url(),
      type: "unknown",
    });
  }

  private async describeNavigation(page: Page): Promise<BrowserSessionNavigation> {
    const current = this.pageNavigations.get(page) ?? {
      sequence: 0,
      occurred_at: null,
      url: page.url(),
      type: "unknown" as const,
    };
    const type = await page
      .evaluate<BrowserSessionNavigationType>(() => {
        const entry = performance.getEntriesByType("navigation")[0] as
          | PerformanceNavigationTiming
          | undefined;
        const observed = entry?.type;
        return observed === "navigate" ||
          observed === "reload" ||
          observed === "back_forward" ||
          observed === "prerender"
          ? observed
          : "unknown";
      })
      .catch(() => current.type);
    const latest = this.pageNavigations.get(page);
    if (latest?.sequence === current.sequence) {
      const updated = { ...latest, type };
      this.pageNavigations.set(page, updated);
      return updated;
    }
    return latest ?? current;
  }

  private selectMostRecentPage(): void {
    const surviving = [...this.pageIndexes.keys()].filter((page) => !page.isClosed());
    surviving.sort((a, b) => (this.pageRecency.get(b) ?? 0) - (this.pageRecency.get(a) ?? 0));
    this.page = surviving[0] ?? null;
    if (this.page) this.pageRecency.set(this.page, ++this.recencyClock);
  }

  /**
   * Snapshot of every event captured since `open()`. Returned objects are
   * copies, so callers can safely store them after `close()`.
   */
  diagnostics(): Diagnostics {
    return {
      consoleEvents: [...this.consoleEvents],
      consoleErrors: this.consoleEvents.filter((e) => e.type === "error"),
      pageErrors: [...this.pageErrors],
      failedRequests: [...this.failedRequests],
      viewport: this.page?.viewportSize() ?? null,
    };
  }

  private paceGate: PaceGate | null | undefined;

  private getPaceGate(): PaceGate | null {
    if (this.paceGate === undefined) {
      this.paceGate =
        this.opts.pace === undefined ? new PaceGate(pacePolicyFromEnv()) : this.opts.pace;
    }
    return this.paceGate;
  }

  async navigate(url: string): Promise<NavigateResult> {
    const page = this.currentPage;
    await this.preparePageIdentity(page);
    const response = await page.goto(url, { waitUntil: this.opts.waitUntil ?? "load" });
    return {
      url: page.url(),
      title: await page.title(),
      status: response?.status() ?? null,
    };
  }

  /**
   * Reload the current page. Preserves cookies + sessionStorage so callers can
   * reproduce sessionStorage-restored UI state (e.g. drawers/modals that open
   * automatically on reload, where Dialog auto-focus + Tooltip-on-focus may
   * interact differently than the click-to-open path).
   */
  async reload(): Promise<NavigateResult> {
    const page = this.currentPage;
    const response = await page.reload({ waitUntil: this.opts.waitUntil ?? "load" });
    return {
      url: page.url(),
      title: await page.title(),
      status: response?.status() ?? null,
    };
  }

  /** Full-page PNG screenshot. Returns the byte count written. */
  async screenshot(path: string, opts: { fullPage?: boolean } = {}): Promise<number> {
    const page = this.currentPage;
    const buf = await page.screenshot({ path, fullPage: opts.fullPage ?? true, type: "png" });
    return buf.length;
  }

  /** Full document + viewport dimensions, for tiling a page into bands. */
  async pageMetrics(): Promise<{
    scrollWidth: number;
    scrollHeight: number;
    viewportWidth: number;
    viewportHeight: number;
  }> {
    return await this.currentPage.evaluate(() => ({
      scrollWidth: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
      scrollHeight: Math.max(
        document.documentElement.scrollHeight,
        document.body?.scrollHeight ?? 0,
      ),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    }));
  }

  /** Full-page PNG as a Buffer, for cropping critique tiles in pixel space. */
  async fullPageScreenshotBuffer(): Promise<Buffer> {
    return await this.currentPage.screenshot({ type: "png", fullPage: true });
  }

  /** Wait for font-driven DOM/layout initialization, with a bounded convergence check. */
  async waitForReviewReady(timeoutMs = 15_000): Promise<void> {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
      throw new RangeError("waitForReviewReady timeoutMs must be an integer from 1 to 60000");
    const settled = await this.currentPage.evaluate(async (timeoutMs) => {
      await document.fonts.ready;
      const deadline = performance.now() + timeoutMs;
      let previous = "";
      let consecutive = 0;
      while (performance.now() < deadline) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const geometry = `${document.documentElement.scrollWidth},${document.documentElement.scrollHeight},${document.body?.scrollWidth},${document.body?.scrollHeight}`;
        const current = geometry + document.documentElement.outerHTML;
        consecutive = current === previous ? consecutive + 1 : 0;
        if (consecutive >= 8) return true;
        previous = current;
      }
      return false;
    }, timeoutMs);
    if (!settled)
      throw new Error(
        "Page review source or layout did not settle; rerun when page initialization completes.",
      );
  }

  /** Base64 PNG of a document-space clip rect. Used to capture one critique tile. */
  async screenshotClipBase64(rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): Promise<string> {
    const buf = await this.currentPage.screenshot({ type: "png", clip: rect });
    return buf.toString("base64");
  }

  /**
   * PNG of a document-space rect captured the way a reader sees it: scroll so
   * the rect's top sits at the top of the viewport, wait for the scroll to
   * settle (instant scroll, then rAF frames until `scrollY` stops moving),
   * and clip the viewport. Restores the scroll position afterwards.
   *
   * Bands are taller than the viewport. Rather than resizing the viewport to
   * the band height (which reflows `vh`-sized layout, moves sticky and fixed
   * elements, and so stops matching what the user sees), the rect is captured
   * in viewport-height pieces at the real viewport and the pieces are
   * stitched with pngjs. The final piece of a multi-piece rect is anchored to
   * the viewport bottom so a fixed header, which sits at the viewport top, is
   * not repeated in the middle of the band. No viewport change is made.
   *
   * Pixels come back at the page's device scale factor, so a rect at DPR 2
   * yields an image twice the rect's CSS size, the same as a full-page
   * screenshot cropped in pixel space would.
   *
   * Parity with the full-page screenshot: a full-page capture renders the
   * whole document as one viewport, so a fixed header or a stuck sticky bar
   * appears once, at its document position. Scrolled, the same element would
   * ride along at the top of every piece and differ from the full-page crop
   * on every band but the first. So while a piece is captured at a non-zero
   * scroll, every `position: fixed`/`sticky` element that has left its
   * scroll-0 document position is given `visibility: hidden` (layout kept,
   * inline style restored afterwards). The result is the region as a
   * full-page screenshot would show it, without the full-page raster.
   */
  async captureRegionByScroll(rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): Promise<Buffer> {
    const [image] = await this.captureRegionsByScroll([rect]);
    return image;
  }

  /** Capture a document-ordered group with one pinned-element inventory and restore. */
  async captureRegionsByScroll(
    rects: Array<{ x: number; y: number; width: number; height: number }>,
  ): Promise<Buffer[]> {
    if (!rects.length) return [];
    const page = this.currentPage;
    for (const rect of rects)
      if (!(rect.width > 0) || !(rect.height > 0)) {
        throw new Error(
          `captureRegionByScroll: rect must have a positive size (got ${rect.width}×${rect.height})`,
        );
      }
    const settle = (top: number, left?: number) =>
      page.evaluate(
        async (target: { top: number; left?: number }) => {
          window.scrollTo({
            left: target.left ?? window.scrollX,
            top: target.top,
            behavior: "instant",
          });
          const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
          let last = Number.NaN;
          for (let i = 0; i < 8; i++) {
            await frame();
            const now = window.scrollY;
            if (now === last) break;
            last = now;
          }
          return {
            scrollX: window.scrollX,
            scrollY: window.scrollY,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
          };
        },
        { top, left },
      );
    const original = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
    const captures: Buffer[] = [];
    // Viewport-pinned candidates, measured at scroll 0 so each later capture
    // can tell "still where the full page shows it" from "riding along".
    await settle(0);
    // Hiding uses opacity, not visibility: `visibility: hidden` on the pinned
    // element is undone by any descendant that sets `visibility: visible`
    // (a revealed brand label inside a sticky bar did exactly that), while
    // opacity is a group effect no descendant can override. Transitions are
    // switched off inline so the capture never lands mid-fade.
    const pinned = await page.evaluateHandle(() => {
      const out: Array<{
        el: HTMLElement;
        top: number;
        priorOpacity: string;
        priorOpacityPriority: string;
        priorTransition: string;
        priorTransitionPriority: string;
        priorStyle: string | null;
        appliedStyle?: string;
      }> = [];
      // Fixed controls can live inside a static shadow host. Walk open roots
      // without hiding their ordinary content or exceeding the total node cap.
      const walkers = [document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT)];
      let visited = 0;
      while (walkers.length && visited < 20_000) {
        const el = walkers[walkers.length - 1].nextNode() as HTMLElement | null;
        if (!el) {
          walkers.pop();
          continue;
        }
        visited++;
        if (el.shadowRoot)
          walkers.push(document.createTreeWalker(el.shadowRoot, NodeFilter.SHOW_ELEMENT));
        const position = getComputedStyle(el).position;
        if (position !== "fixed" && position !== "sticky") continue;
        out.push({
          el,
          top: el.getBoundingClientRect().top + window.scrollY,
          priorOpacity: el.style.getPropertyValue("opacity"),
          priorOpacityPriority: el.style.getPropertyPriority("opacity"),
          priorTransition: el.style.getPropertyValue("transition"),
          priorTransitionPriority: el.style.getPropertyPriority("transition"),
          priorStyle: el.getAttribute("style"),
        });
      }
      return out;
    });
    const syncPinned = (mode: "hide-moved" | "restore") =>
      page.evaluate(
        async ([entries, action]) => {
          for (const entry of entries) {
            const restore = () => {
              if (entry.appliedStyle === undefined) return;
              const unchanged = entry.el.getAttribute("style") === entry.appliedStyle;
              // Restore opacity while transitions are still disabled. Restoring both
              // declarations in one style flush starts a new fade from zero.
              if (
                entry.el.style.getPropertyValue("opacity") === "0" &&
                entry.el.style.getPropertyPriority("opacity") === "important"
              )
                entry.el.style.setProperty(
                  "opacity",
                  entry.priorOpacity,
                  entry.priorOpacityPriority,
                );
              void getComputedStyle(entry.el).opacity;
              if (
                entry.el.style.getPropertyValue("transition") === "none" &&
                entry.el.style.getPropertyPriority("transition") === "important"
              )
                entry.el.style.setProperty(
                  "transition",
                  entry.priorTransition,
                  entry.priorTransitionPriority,
                );
              // Preserve the exact original attribute, including its absence. Do
              // not replace styles changed by the page while our override was active.
              if (unchanged) {
                if (entry.priorStyle === null) entry.el.removeAttribute("style");
                else entry.el.setAttribute("style", entry.priorStyle);
              }
              entry.appliedStyle = undefined;
            };
            if (action === "restore") {
              restore();
              continue;
            }
            const now = entry.el.getBoundingClientRect().top + window.scrollY;
            if (Math.abs(now - entry.top) > 1) {
              if (entry.appliedStyle !== undefined) {
                if (entry.el.getAttribute("style") !== entry.appliedStyle)
                  throw new Error(
                    "Pinned styles changed during native capture; source is unstable.",
                  );
                continue;
              }
              entry.priorStyle = entry.el.getAttribute("style");
              entry.priorOpacity = entry.el.style.getPropertyValue("opacity");
              entry.priorOpacityPriority = entry.el.style.getPropertyPriority("opacity");
              entry.priorTransition = entry.el.style.getPropertyValue("transition");
              entry.priorTransitionPriority = entry.el.style.getPropertyPriority("transition");
              entry.el.style.setProperty("transition", "none", "important");
              entry.el.style.setProperty("opacity", "0", "important");
              entry.appliedStyle = entry.el.getAttribute("style")!;
            } else {
              restore();
            }
          }
          // Let the style change paint before the screenshot is taken.
          await new Promise<void>((r) => requestAnimationFrame(() => r()));
        },
        [pinned, mode] as const,
      );
    try {
      for (const rect of rects) {
        const pieces: Buffer[] = [];
        const bottom = rect.y + rect.height;
        let cursor = rect.y;
        let first = true;
        while (cursor < bottom) {
          const remaining = bottom - cursor;
          // Top-align the piece; a final partial piece is then re-anchored to
          // the viewport bottom once the viewport height is known.
          let view = await settle(cursor);
          if (!first && remaining < view.innerHeight) {
            view = await settle(Math.max(0, bottom - view.innerHeight));
          }
          await syncPinned("hide-moved");
          const offset = cursor - view.scrollY;
          if (offset < 0 || offset >= view.innerHeight) {
            throw new Error(
              `captureRegionByScroll: document y ${cursor} is not reachable in the viewport ` +
                `(scrollY ${view.scrollY}, innerHeight ${view.innerHeight})`,
            );
          }
          const pieceHeight = Math.min(remaining, view.innerHeight - offset);
          const clipX = Math.max(0, rect.x - view.scrollX);
          const clipWidth = Math.min(rect.width, view.innerWidth - clipX);
          if (!(clipWidth > 0)) {
            throw new Error(
              `captureRegionByScroll: document x ${rect.x} is outside the viewport (innerWidth ${view.innerWidth})`,
            );
          }
          pieces.push(
            await page.screenshot({
              type: "png",
              clip: { x: clipX, y: offset, width: clipWidth, height: pieceHeight },
            }),
          );
          cursor += pieceHeight;
          first = false;
        }
        captures.push(stitchPngRows(pieces));
      }
    } finally {
      try {
        await syncPinned("restore");
      } finally {
        await pinned.dispose();
        await settle(original.y, original.x);
        await this.waitForReviewReady();
      }
    }
    return captures;
  }

  /** Document-space rects + labels for each element matching `selector` (semantic tiling). */
  async elementTiles(
    selector: string,
  ): Promise<Array<{ label: string; x: number; y: number; width: number; height: number }>> {
    return await this.currentPage.evaluate((sel) => {
      const out: Array<{ label: string; x: number; y: number; width: number; height: number }> = [];
      const sx = window.scrollX;
      const sy = window.scrollY;
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const tag = el.tagName.toLowerCase();
        const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/)[0] : "";
        out.push({
          label: el.id ? `${tag}#${el.id}` : cls ? `${tag}.${cls}` : tag,
          x: Math.max(0, r.x + sx),
          y: Math.max(0, r.y + sy),
          width: r.width,
          height: r.height,
        });
      }
      return out;
    }, selector);
  }

  /**
   * Extract the page's visual atoms for content-aware tiling (tiling.ts):
   * text line boxes (one per rendered line, so a cut between the lines of a
   * paragraph is legal), replaced/intrinsically-visual elements, and small
   * bordered boxes (cards, callouts — height-capped so section wrappers
   * don't count). Coordinates are document-space CSS px.
   */
  async visualAtoms(): Promise<
    Array<{ kind: "text-line" | "replaced" | "box"; top: number; bottom: number }>
  > {
    return await this.currentPage.evaluate(() => {
      const atoms: Array<{ kind: "text-line" | "replaced" | "box"; top: number; bottom: number }> =
        [];
      const sy = window.scrollY;

      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node: Node | null = walker.nextNode();
      while (node) {
        if (node.textContent && node.textContent.trim().length > 0) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const r of Array.from(range.getClientRects())) {
            if (r.height > 0 && r.width > 0) {
              atoms.push({ kind: "text-line", top: r.top + sy, bottom: r.bottom + sy });
            }
          }
        }
        node = walker.nextNode();
      }

      for (const el of Array.from(
        document.querySelectorAll("img, svg, canvas, video, input, button, select, textarea, hr"),
      )) {
        // Children of an inline <svg> are covered by the root svg's rect.
        if (el instanceof SVGElement && el.ownerSVGElement) continue;
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.width > 0) {
          atoms.push({ kind: "replaced", top: r.top + sy, bottom: r.bottom + sy });
        }
      }

      for (const el of Array.from(document.body.querySelectorAll("*"))) {
        if (el instanceof SVGElement) continue;
        const cs = getComputedStyle(el);
        const hasEdge =
          (Number.parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== "none") ||
          Number.parseFloat(cs.borderRadius) > 0;
        if (!hasEdge) continue;
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.height <= 600 && r.width > 0) {
          atoms.push({ kind: "box", top: r.top + sy, bottom: r.bottom + sy });
        }
      }

      return atoms;
    });
  }

  /**
   * Capture the page's QA signature for diff-aware classification
   * (qa-plan.ts): a structural fingerprint per element (path, tag, canonical
   * attributes, direct-text digest, nearest stable-ancestor anchor) plus
   * applied-stylesheet digests. DOM equality alone never proves a change is
   * text-only — a one-line edit to a linked stylesheet changes zero DOM bytes
   * and every pixel — so external sheet text is fetched and digested too; an
   * unreadable sheet records digest "unavailable" and the classifier widens.
   */
  async qaSignature(): Promise<{
    nodes: Array<{
      path: string;
      tag: string;
      attrs: string;
      text?: string;
      visual?: string;
      anchor?: { selector: string; path: string };
    }>;
    stylesheets: Array<{ key: string; kind: "external" | "inline"; digest: string }>;
    domHtml: string;
    truncated: boolean;
  }> {
    return await this.currentPage.evaluate(async () => {
      const MAX_NODES = 20_000;
      const fnv = (text: string): string => {
        let hash = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) {
          hash ^= text.charCodeAt(i);
          hash = Math.imul(hash, 0x01000193);
        }
        return `${(hash >>> 0).toString(16).padStart(8, "0")}-${text.length}`;
      };

      // Anchor uniqueness prepass: an id or data-qa-scope value that appears
      // more than once is not a stable anchor.
      const idCount = new Map<string, number>();
      for (const el of Array.from(document.querySelectorAll("[id]"))) {
        idCount.set(el.id, (idCount.get(el.id) ?? 0) + 1);
      }
      const scopeCount = new Map<string, number>();
      for (const el of Array.from(document.querySelectorAll("[data-qa-scope]"))) {
        const v = el.getAttribute("data-qa-scope") ?? "";
        scopeCount.set(v, (scopeCount.get(v) ?? 0) + 1);
      }
      const anchorFor = (el: Element): string | null => {
        if (el.id && idCount.get(el.id) === 1) return `#${CSS.escape(el.id)}`;
        const scope = el.getAttribute("data-qa-scope");
        if (scope && scopeCount.get(scope) === 1) {
          return `[data-qa-scope="${CSS.escape(scope)}"]`;
        }
        return null;
      };

      const SKIP = new Set(["SCRIPT", "NOSCRIPT", "TEMPLATE", "STYLE", "LINK", "META"]);
      // Leaves whose subtree is fingerprinted as one opaque unit (mirrors the
      // replaced-element treatment in visual atoms).
      const LEAF = new Set(["SVG", "CANVAS", "VIDEO", "IFRAME", "OBJECT"]);
      const nodes: Array<{
        path: string;
        tag: string;
        attrs: string;
        text?: string;
        visual?: string;
        anchor?: { selector: string; path: string };
      }> = [];
      let truncated = false;

      const visit = (
        el: Element,
        path: string,
        anchor: { selector: string; path: string } | undefined,
      ): void => {
        if (nodes.length >= MAX_NODES) {
          truncated = true;
          return;
        }
        const tag = el.tagName.toLowerCase();
        const attrs = el
          .getAttributeNames()
          .sort()
          .map((name) => `${name}=${el.getAttribute(name) ?? ""}`)
          .join("\x1f");
        const isLeaf = LEAF.has(el.tagName.toUpperCase());
        let text: string | undefined;
        let visual: string | undefined;
        if (isLeaf) {
          if (el instanceof HTMLCanvasElement) {
            try {
              visual = fnv(el.toDataURL("image/png"));
            } catch {
              visual = "unavailable";
            }
          } else {
            visual = fnv(el.innerHTML);
          }
        } else {
          let direct = "";
          for (const child of Array.from(el.childNodes)) {
            if (child.nodeType === Node.TEXT_NODE) direct += child.textContent ?? "";
          }
          const normalized = direct.replace(/\s+/g, " ").trim();
          if (normalized) text = fnv(normalized);
        }
        nodes.push({
          path,
          tag,
          attrs,
          ...(text !== undefined ? { text } : {}),
          ...(visual !== undefined ? { visual } : {}),
          ...(anchor ? { anchor } : {}),
        });
        if (isLeaf) return;
        const own = anchorFor(el);
        const childAnchor = own ? { selector: own, path } : anchor;
        let index = 0;
        for (const child of Array.from(el.children)) {
          if (SKIP.has(child.tagName.toUpperCase())) continue;
          visit(child, `${path}>${child.tagName.toLowerCase()}:${index}`, childAnchor);
          index++;
        }
      };
      if (document.body) visit(document.body, "body", undefined);

      const stylesheets: Array<{ key: string; kind: "external" | "inline"; digest: string }> = [];
      let inlineIdx = 0;
      for (const sheet of Array.from(document.styleSheets)) {
        const href = sheet.href;
        const key = href ?? `inline:${inlineIdx}`;
        if (!href) inlineIdx++;
        let digest = "unavailable";
        try {
          digest = fnv(
            Array.from(sheet.cssRules)
              .map((rule) => rule.cssText)
              .join("\n"),
          );
        } catch {
          // Cross-origin: cssRules throws. Fetch the sheet text instead; a
          // CORS-blocked fetch leaves the digest "unavailable" on purpose.
          if (href) {
            try {
              const res = await fetch(href);
              if (res.ok) digest = fnv(await res.text());
            } catch {
              /* stays unavailable */
            }
          }
        }
        stylesheets.push({ key, kind: href ? "external" : "inline", digest });
      }
      let adoptedIdx = 0;
      for (const sheet of document.adoptedStyleSheets ?? []) {
        try {
          stylesheets.push({
            key: `adopted:${adoptedIdx}`,
            kind: "inline",
            digest: fnv(
              Array.from(sheet.cssRules)
                .map((rule) => rule.cssText)
                .join("\n"),
            ),
          });
        } catch {
          stylesheets.push({ key: `adopted:${adoptedIdx}`, kind: "inline", digest: "unavailable" });
        }
        adoptedIdx++;
      }

      return { nodes, stylesheets, domHtml: document.documentElement.outerHTML, truncated };
    });
  }

  /**
   * Capture a full-page screenshot from an explicit capture viewport and
   * evaluate the caller's final evidence expression immediately before the
   * pixels are written. Playwright normally manages the full-page viewport
   * internally, which leaves callers unable to inspect fixed/sticky geometry
   * in the state the PNG actually renders.
   */
  async screenshotWithEvaluation<T = unknown>(
    path: string,
    evaluation: string,
    opts: { fullPage?: boolean } = {},
  ): Promise<{
    bytes: number;
    evaluation: T;
    viewport: { width: number; height: number };
    evidence: {
      converged: boolean;
      reason: string;
      passes: number;
      max_passes: number;
      max_dimension: number;
      max_pixels: number;
      original_viewport: { width: number; height: number };
      evaluated_viewport: { width: number; height: number };
      document_extent_before_evaluation: { width: number; height: number };
      document_extent_after_evaluation: { width: number; height: number };
      document_extent_after_screenshot: { width: number; height: number };
      screenshot: { width: number; height: number; bytes: number };
    };
  }> {
    const page = this.currentPage;
    const fullPage = opts.fullPage ?? true;
    const maxPasses = 4;
    const maxDimension = 32_000;
    const maxPixels = 128_000_000;
    const documentExtent = () =>
      page.evaluate(() => ({
        width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
        height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
      }));
    const originalViewport = page.viewportSize();
    if (!originalViewport) {
      throw new Error("Capture-state evaluation requires a page with an explicit viewport.");
    }
    let captureViewport = originalViewport;
    let passes = fullPage ? 0 : 1;
    let extentBeforeEvaluation = await documentExtent();
    let bounded = true;
    if (fullPage) {
      for (let pass = 0; pass < maxPasses; pass += 1) {
        passes = pass + 1;
        const nextViewport = {
          width: originalViewport.width,
          height: Math.max(originalViewport.height, Math.ceil(extentBeforeEvaluation.height)),
        };
        bounded =
          nextViewport.width <= maxDimension &&
          nextViewport.height <= maxDimension &&
          nextViewport.width * nextViewport.height <= maxPixels;
        if (!bounded) break;
        if (
          nextViewport.width === captureViewport.width &&
          nextViewport.height === captureViewport.height &&
          extentBeforeEvaluation.width <= captureViewport.width &&
          extentBeforeEvaluation.height === captureViewport.height
        ) {
          break;
        }
        captureViewport = nextViewport;
        await page.setViewportSize(captureViewport);
        extentBeforeEvaluation = await documentExtent();
      }
    }
    try {
      const evaluationResult = await page.evaluate<T>(evaluation);
      const extentAfterEvaluation = await documentExtent();
      const buf = await page.screenshot({ path, fullPage: fullPage && bounded, type: "png" });
      const extentAfterScreenshot = await documentExtent();
      const screenshot = {
        width: buf.readUInt32BE(16),
        height: buf.readUInt32BE(20),
        bytes: buf.length,
      };
      const exact = fullPage
        ? bounded &&
          captureViewport.width === extentBeforeEvaluation.width &&
          captureViewport.height === extentBeforeEvaluation.height &&
          captureViewport.width === extentAfterEvaluation.width &&
          captureViewport.height === extentAfterEvaluation.height &&
          captureViewport.width === extentAfterScreenshot.width &&
          captureViewport.height === extentAfterScreenshot.height &&
          captureViewport.width === screenshot.width &&
          captureViewport.height === screenshot.height
        : captureViewport.width === screenshot.width &&
          captureViewport.height === screenshot.height;
      const reason = !bounded
        ? "capture_bounds_exceeded"
        : exact
          ? "capture_viewport_converged"
          : "capture_viewport_non_convergent";
      return {
        bytes: buf.length,
        evaluation: evaluationResult,
        viewport: captureViewport,
        evidence: {
          converged: exact,
          reason,
          passes,
          max_passes: maxPasses,
          max_dimension: maxDimension,
          max_pixels: maxPixels,
          original_viewport: originalViewport,
          evaluated_viewport: captureViewport,
          document_extent_before_evaluation: extentBeforeEvaluation,
          document_extent_after_evaluation: extentAfterEvaluation,
          document_extent_after_screenshot: extentAfterScreenshot,
          screenshot,
        },
      };
    } finally {
      if (
        captureViewport.width !== originalViewport.width ||
        captureViewport.height !== originalViewport.height
      ) {
        await page.setViewportSize(originalViewport);
      }
    }
  }

  /**
   * Plain-text snapshot of the document body. Suitable as a coarse "what's
   * on screen" signal for LLM iteration loops. For richer extraction, use
   * `htmlContent()` and pipe through a readability filter.
   */
  async textSnapshot(selector?: string): Promise<string> {
    const page = this.currentPage;
    if (selector) {
      const el = await page.$(selector);
      if (!el) throw new Error(`Selector matched nothing: ${selector}`);
      return await el.evaluate((node) => (node as HTMLElement).innerText ?? "");
    }
    return await page.evaluate(() => document.body?.innerText ?? "");
  }

  /** Raw outer HTML of the page (or a selector if provided). */
  async htmlContent(selector?: string): Promise<string> {
    const page = this.currentPage;
    if (selector) {
      const el = await page.$(selector);
      if (!el) throw new Error(`Selector matched nothing: ${selector}`);
      return await el.evaluate((node) => (node as Element).outerHTML);
    }
    return await page.content();
  }

  /**
   * Self-contained snapshot of the page: stylesheets inlined, fonts and images
   * embedded as data: URIs, everything else rewritten to absolute URLs on the
   * captured origin. Use this for anything written to a file — a raw
   * `htmlContent()` dump renders unstyled once it leaves the page's own origin.
   */
  async standaloneHtml(
    opts: { maxResourceBytes?: number; maxTotalResourceBytes?: number } = {},
  ): Promise<StandaloneHtmlResult> {
    return await this.currentPage.evaluate(buildStandaloneHtmlScript(), {
      maxResourceBytes: opts.maxResourceBytes ?? DEFAULT_MAX_RESOURCE_BYTES,
      maxTotalResourceBytes: opts.maxTotalResourceBytes ?? DEFAULT_MAX_TOTAL_RESOURCE_BYTES,
    });
  }

  async click(selector: string): Promise<void> {
    await this.currentPage.click(selector);
  }

  async fill(selector: string, value: string): Promise<void> {
    await this.currentPage.fill(selector, value);
  }

  async press(key: string): Promise<void> {
    await this.currentPage.keyboard.press(key);
  }

  async waitForSelector(selector: string, timeout?: number): Promise<void> {
    await this.currentPage.waitForSelector(selector, timeout ? { timeout } : undefined);
  }

  /** Evaluate JS in the page context. Caller is responsible for safety. */
  async evaluate<T = unknown>(script: string): Promise<T> {
    return await this.currentPage.evaluate(script);
  }

  /**
   * Read the system clipboard via the page context. Grants `clipboard-read`
   * to the page's origin first because Chromium gates `navigator.clipboard
   * .readText()` behind a user-gesture + permission check; in headless
   * Playwright there is no user gesture, so the permission grant is the
   * substitute. Returns an empty string if the read returns nullish or
   * throws (insecure context, focus race). Used by `browse --batch
   * clipboard ...` to verify a UI Copy action end-to-end.
   */
  async readClipboard(): Promise<string> {
    if (!this.context) throw new Error("Browser not opened. Call open() first.");
    const url = this.currentPage.url();
    try {
      const origin = new URL(url).origin;
      await this.context.grantPermissions(["clipboard-read"], { origin });
    } catch {
      /* about:blank / data: URL, skip permission; evaluate may still work */
    }
    return await this.currentPage.evaluate(async () => {
      try {
        const text = await navigator.clipboard.readText();
        return typeof text === "string" ? text : "";
      } catch {
        return "";
      }
    });
  }

  async sessionStatus(): Promise<BrowserSessionStatus> {
    const tabs = await this.sessionTabs();
    const active = tabs.find((tab) => tab.active);
    if (!active) throw new BrowserSessionActionError("no_active_tab", "No active browser tab.");
    return {
      phase: "ready",
      active_tab: active.index,
      tab_count: tabs.length,
      revision: this.sessionRevision,
      navigation: active.navigation,
    };
  }

  async sessionTabs(): Promise<BrowserSessionTab[]> {
    this.selectMostRecentPageIfNeeded();
    const pages = [...this.pageIndexes.entries()]
      .filter(([page]) => !page.isClosed())
      .sort((a, b) => a[1] - b[1]);
    return await Promise.all(
      pages.map(async ([page, index]) => ({
        index,
        title: await page.title().catch(() => ""),
        url: page.url(),
        active: page === this.page,
        revision: this.sessionRevision,
        navigation: await this.describeNavigation(page),
      })),
    );
  }

  async sessionSelectTab(index: number): Promise<BrowserSessionTab> {
    const page = this.pageForIndex(index);
    await page.bringToFront();
    this.setActivePage(page);
    this.sessionRevision++;
    return this.describeTab(page);
  }

  async sessionOpenTab(url: string): Promise<BrowserSessionTab> {
    if (!this.context) throw new BrowserSessionActionError("not_ready", "Browser is not open.");
    const previous = this.page;
    const page = await this.context.newPage();
    this.trackPage(page, true);
    try {
      await this.preparePageIdentity(page);
      await page.goto(url, { waitUntil: this.opts.waitUntil ?? "load" });
      this.sessionRevision++;
      return await this.describeTab(page);
    } catch (error) {
      await page.close().catch(() => {});
      if (previous && !previous.isClosed()) this.setActivePage(previous);
      throw error;
    }
  }

  async sessionCloseTab(index: number): Promise<BrowserSessionTab> {
    const surviving = [...this.pageIndexes.keys()].filter((page) => !page.isClosed());
    if (surviving.length <= 1) {
      throw new BrowserSessionActionError("final_tab", "The final browser tab cannot be closed.");
    }
    const page = this.pageForIndex(index);
    await page.close();
    this.selectMostRecentPageIfNeeded();
    this.sessionRevision++;
    return this.describeTab(this.currentPage);
  }

  async sessionGoto(url: string): Promise<BrowserSessionTab> {
    const page = this.currentPage;
    await page.goto(url, { waitUntil: this.opts.waitUntil ?? "load" });
    this.sessionRevision++;
    return this.describeTab(page);
  }

  async sessionReload(): Promise<BrowserSessionTab> {
    const page = this.currentPage;
    await page.reload({ waitUntil: this.opts.waitUntil ?? "load" });
    this.sessionRevision++;
    return this.describeTab(page);
  }

  async sessionClick(locator: BrowserSessionLocator): Promise<{ revision: number }> {
    const target = await this.strictSessionLocator(locator);
    await target.click();
    this.sessionRevision++;
    return { revision: this.sessionRevision };
  }

  async sessionFill(locator: BrowserSessionLocator, value: string): Promise<{ revision: number }> {
    const target = await this.strictSessionLocator(locator);
    await target.fill(value);
    this.sessionRevision++;
    return { revision: this.sessionRevision };
  }

  async sessionPress(key: string): Promise<{ revision: number }> {
    await this.currentPage.keyboard.press(key);
    this.sessionRevision++;
    return { revision: this.sessionRevision };
  }

  async sessionWait(locator: BrowserSessionLocator): Promise<{ revision: number }> {
    const target = this.sessionLocator(locator);
    await target.first().waitFor({ state: "visible" });
    await this.requireStrictLocator(target);
    this.sessionRevision++;
    return { revision: this.sessionRevision };
  }

  async sessionInspect(locator?: BrowserSessionLocator): Promise<BrowserSessionInspection> {
    const page = this.currentPage;
    const tabIndex = this.pageIndexes.get(page);
    if (tabIndex === undefined) {
      throw new BrowserSessionActionError("no_active_tab", "No active browser tab.");
    }
    const rawText = locator
      ? await (await this.strictSessionLocator(locator)).innerText()
      : await page.locator("body").innerText();
    const textResult = truncateUtf8(rawText, 256 * 1024);
    const observed = await page.evaluate(() => {
      const visible = (element: Element): boolean => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number(style.opacity) > 0 &&
          rect.width > 0 &&
          rect.height > 0
        );
      };
      const named = (element: Element): string => {
        const aria = element.getAttribute("aria-label")?.trim();
        if (aria) return aria;
        const labelledBy = element.getAttribute("aria-labelledby");
        if (labelledBy) {
          const text = labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
            .filter(Boolean)
            .join(" ");
          if (text) return text;
        }
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
          const label = element.labels?.[0]?.textContent?.trim();
          if (label) return label;
          return element.placeholder?.trim() ?? "";
        }
        if (element instanceof HTMLSelectElement) {
          return element.labels?.[0]?.textContent?.trim() ?? "";
        }
        return element.textContent?.replace(/\s+/g, " ").trim().slice(0, 200) ?? "";
      };
      const describe = (element: Element): BrowserSessionControl => {
        const tag = element.tagName.toLowerCase();
        const role = element.getAttribute("role")?.trim();
        let kind = role || tag;
        if (element instanceof HTMLAnchorElement) kind = "link";
        if (element instanceof HTMLButtonElement) kind = "button";
        const attributes: Record<string, string | boolean> = {};
        const type = element.getAttribute("type")?.trim();
        if (type) attributes.type = type;
        const name = element.getAttribute("name")?.trim();
        if (name) attributes.name = name;
        const autocomplete = element.getAttribute("autocomplete")?.trim();
        if (autocomplete) attributes.autocomplete = autocomplete;
        if (element instanceof HTMLAnchorElement && element.href) {
          try {
            const href = new URL(element.href);
            href.username = "";
            href.password = "";
            href.search = "";
            href.hash = "";
            attributes.href = href.toString();
          } catch {
            // Ignore malformed link targets.
          }
        }
        if ("disabled" in element && (element as HTMLInputElement).disabled) {
          attributes.disabled = true;
        }
        if (
          (element instanceof HTMLInputElement && element.type !== "hidden") ||
          element instanceof HTMLTextAreaElement ||
          element instanceof HTMLSelectElement
        ) {
          return {
            kind,
            name: named(element),
            attributes,
            has_value: element.value.length > 0,
          };
        }
        return { kind, name: named(element), attributes };
      };
      const selector = [
        "a[href]",
        "button",
        "input:not([type=hidden])",
        "select",
        "textarea",
        '[role="button"]',
        '[role="link"]',
        '[role="checkbox"]',
        '[role="radio"]',
        '[role="textbox"]',
        '[role="combobox"]',
      ].join(",");
      const controls = Array.from(document.querySelectorAll(selector))
        .filter(visible)
        .slice(0, 500)
        .map(describe);
      const focus = document.activeElement;
      return {
        controls,
        focus: focus && focus !== document.body && visible(focus) ? describe(focus) : null,
      };
    });
    return {
      active_tab: tabIndex,
      url: page.url(),
      title: await page.title(),
      text: textResult.text,
      controls: observed.controls,
      focus: observed.focus,
      revision: this.sessionRevision,
      navigation: await this.describeNavigation(page),
      truncated: textResult.truncated,
    };
  }

  async sessionScreenshot(outInput: string): Promise<BrowserSessionScreenshot> {
    const out = resolve(outInput);
    let parent: ReturnType<typeof statSync>;
    try {
      parent = statSync(dirname(out));
    } catch {
      throw new BrowserSessionActionError(
        "screenshot_parent_missing",
        "Screenshot parent directory must already exist.",
      );
    }
    if (!parent.isDirectory()) {
      throw new BrowserSessionActionError(
        "screenshot_parent_invalid",
        "Screenshot parent is not a directory.",
      );
    }
    const buffer = await this.currentPage.screenshot({ type: "png", fullPage: true });
    if (buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG") {
      throw new BrowserSessionActionError("screenshot_invalid", "Browser returned an invalid PNG.");
    }
    try {
      writeFileSync(out, buffer, { flag: "wx", mode: 0o600 });
      chmodSync(out, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new BrowserSessionActionError(
          "screenshot_exists",
          "Screenshot output already exists.",
        );
      }
      throw error;
    }
    this.sessionRevision++;
    return {
      path: out,
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
      revision: this.sessionRevision,
    };
  }

  private sessionLocator(locator: BrowserSessionLocator): Locator {
    const page = this.currentPage;
    switch (locator.kind) {
      case "selector":
        return page.locator(locator.value);
      case "role":
        return page.getByRole(locator.value as Parameters<Page["getByRole"]>[0], {
          ...(locator.name === undefined ? {} : { name: locator.name, exact: !locator.partial }),
        });
      case "label":
        return page.getByLabel(locator.value, { exact: !locator.partial });
      case "text":
        return page.getByText(locator.value, { exact: !locator.partial });
    }
  }

  private async strictSessionLocator(locator: BrowserSessionLocator): Promise<Locator> {
    return this.requireStrictLocator(this.sessionLocator(locator));
  }

  private async requireStrictLocator(locator: Locator): Promise<Locator> {
    const count = await locator.count();
    if (count === 0) {
      throw new BrowserSessionActionError("locator_not_found", "Locator matched no elements.");
    }
    if (count !== 1) {
      throw new BrowserSessionActionError(
        "locator_ambiguous",
        `Locator matched ${count} elements; refine it before acting.`,
      );
    }
    return locator;
  }

  private pageForIndex(index: number): Page {
    const entry = [...this.pageIndexes.entries()].find(
      ([page, pageIndex]) => pageIndex === index && !page.isClosed(),
    );
    if (!entry) throw new BrowserSessionActionError("tab_not_found", "Browser tab was not found.");
    return entry[0];
  }

  private async describeTab(page: Page): Promise<BrowserSessionTab> {
    const index = this.pageIndexes.get(page);
    if (index === undefined || page.isClosed()) {
      throw new BrowserSessionActionError("tab_not_found", "Browser tab was not found.");
    }
    return {
      index,
      title: await page.title().catch(() => ""),
      url: page.url(),
      active: page === this.page,
      revision: this.sessionRevision,
      navigation: await this.describeNavigation(page),
    };
  }

  private selectMostRecentPageIfNeeded(): void {
    if (!this.page || this.page.isClosed()) this.selectMostRecentPage();
  }

  /**
   * Run occlusion checks on one or more selectors. For each, samples a grid
   * of points inside the element's bounding rect and uses
   * `document.elementFromPoint` to detect whether the target is the topmost
   * paintable element at each sample. Catches the class of UI bugs where
   * an element's rect IS in-viewport but a higher-z-index sibling is
   * painting over it.
   */
  async checkVisibility(
    selectors: string[],
    opts: CheckVisibilityOptions = {},
  ): Promise<VisibilityResult[]> {
    return await this.currentPage.evaluate(buildVisibilityCheck(), {
      selectors,
      sampleGrid: opts.sampleGrid ?? 3,
    });
  }

  /** Inject annotation overlays for visibility results. Used before screenshot. */
  async annotateVisibility(results: VisibilityResult[]): Promise<void> {
    await this.currentPage.evaluate(buildAnnotateScript(), { results });
  }

  /** Remove visibility annotation overlays. */
  async clearVisibilityAnnotations(): Promise<void> {
    await this.currentPage.evaluate(buildClearAnnotationsScript());
  }

  /**
   * Measure each selector's bounding rect + viewport-fill + parent-fill
   * ratios. Catches the class of mobile-layout bug where a table sits at
   * (say) 85% viewport fill because of stacked padding: every per-element
   * check passes, but the user sees too-narrow content.
   */
  async checkWidth(selectors: string[]): Promise<WidthResult[]> {
    return await this.currentPage.evaluate(buildWidthCheck(), { selectors });
  }

  /**
   * Detect horizontal overflow at the document level. Returns viewport size,
   * `document.scrollWidth`, and the top N elements protruding past the
   * viewport's right edge. Catches the class of bug where a nav/table is
   * wider than the viewport, forcing horizontal scroll on mobile.
   */
  async checkOverflow(opts: { sampleLimit?: number } = {}): Promise<OverflowResult> {
    return await this.currentPage.evaluate(buildOverflowCheck(), {
      sampleLimit: opts.sampleLimit ?? 5,
    });
  }

  /**
   * Scan text blocks for runts — a single word alone on a block's last
   * visual line. Word-count per line via per-word Range rects (the width
   * of the last line is deliberately NOT the signal; see runts.ts).
   */
  async checkRunts(
    opts: { scope?: string | null; minChars?: number; maxFindings?: number } = {},
  ): Promise<RuntsResult> {
    const maxFindings = opts.maxFindings === undefined ? 50 : opts.maxFindings;
    if (!Number.isInteger(maxFindings) || maxFindings < 1 || maxFindings > 5000) {
      throw new Error("maxFindings must be an integer from 1 to 5000.");
    }
    return await this.currentPage.evaluate(buildRuntsCheck(), {
      scope: opts.scope ?? null,
      minChars: opts.minChars ?? 40,
      maxFindings,
    });
  }

  /** Inject annotation overlays for runt hits. Used before screenshot. */
  async annotateRunts(result: RuntsResult): Promise<void> {
    await this.currentPage.evaluate(buildRuntsAnnotateScript(), { runts: result.runts });
  }

  /** Remove runt annotation overlays. */
  async clearRuntsAnnotations(): Promise<void> {
    await this.currentPage.evaluate(buildClearRuntsAnnotationsScript());
  }

  /** Inject annotation overlays for width + overflow results. Used before screenshot. */
  async annotateLayout(args: {
    widths: WidthResult[];
    overflow: OverflowResult | null;
    widthThreshold: number;
  }): Promise<void> {
    await this.currentPage.evaluate(buildLayoutAnnotateScript(), args);
  }

  /** Remove layout annotation overlays. */
  async clearLayoutAnnotations(): Promise<void> {
    await this.currentPage.evaluate(buildClearLayoutAnnotationsScript());
  }

  /** Run the selector-scoped rendered-geometry rule family in one page evaluation. */
  async checkLayoutLint(request: LayoutLintRequest): Promise<LayoutLintResult> {
    return await this.currentPage.evaluate(buildLayoutLintCheck(), request);
  }

  /** Draw one document-space annotation layer for rendered-geometry results. */
  async annotateLayoutLint(result: LayoutLintResult): Promise<void> {
    await this.currentPage.evaluate(buildLayoutLintAnnotateScript(), result);
  }

  /** Remove rendered-geometry annotations. */
  async clearLayoutLintAnnotations(): Promise<void> {
    await this.currentPage.evaluate(buildClearLayoutLintAnnotationsScript());
  }

  /** Run the requested content checks (placeholder/image/truncation/contrast) in one evaluation. */
  async checkContent(request: ContentChecksRequest): Promise<ContentChecksResult> {
    return await this.currentPage.evaluate(buildContentChecks(), request);
  }

  /** Evaluate value assertions (text/contains/matches/count/exists/absent) against the page. */
  async checkAsserts(specs: AssertSpec[]): Promise<AssertResult[]> {
    return await this.currentPage.evaluate(buildAssertCheck(), specs);
  }

  /** Draw one document-space annotation layer for content-check hits. */
  async annotateContent(boxes: ContentAnnotationBox[]): Promise<void> {
    await this.currentPage.evaluate(buildContentAnnotateScript(), { boxes });
  }

  /** Remove content-check annotations. */
  async clearContentAnnotations(): Promise<void> {
    await this.currentPage.evaluate(buildClearContentAnnotationsScript());
  }

  /**
   * Run the target-size rule against the page or explicit scopes. The
   * dependency's browser bundle is evaluated directly in the page context so
   * a document CSP cannot silently block a script element.
   */
  async checkTargetSize(
    selectors: Array<string | null>,
    profile: TargetSizeProfile,
  ): Promise<TargetSizeResult[]> {
    await this.currentPage.evaluate(axe.source);
    const results: TargetSizeResult[] = [];
    for (const selector of selectors) {
      results.push(
        await this.currentPage.evaluate(buildTargetSizeCheck(), {
          selector,
          profile,
        }),
      );
    }
    return results;
  }

  /**
   * Run the WCAG A/AA rule set against the page or explicit scopes. Like the
   * target-size check, the engine bundle is evaluated in the page context so a
   * document CSP cannot block it.
   */
  async checkA11y(
    selectors: Array<string | null>,
    args: Omit<A11yCheckArgs, "selector">,
  ): Promise<A11yResult[]> {
    await this.currentPage.evaluate(axe.source);
    const results: A11yResult[] = [];
    for (const selector of selectors) {
      results.push(await this.currentPage.evaluate(buildA11yCheck(), { ...args, selector }));
    }
    return results;
  }

  /**
   * Enlarge text on the current page, as a reader's browser text-size setting
   * (`browser`) or operating-system text scale (`os`) would. The override lives
   * on a CDP session kept for the page's lifetime; factor 1 restores defaults.
   */
  async applyTextScale(factor: number, source: TextScaleSource): Promise<void> {
    if (!this.context) throw new Error("Browser not opened. Call open() first.");
    const page = this.currentPage;
    let session = this.textScaleSessions.get(page);
    if (!session) {
      session = await this.context.newCDPSession(page);
      this.textScaleSessions.set(page, session);
    }
    if (source === "os") {
      await session.send("Emulation.setEmulatedOSTextScale", { scale: factor });
    } else {
      await session.send("Page.setFontSizes", {
        fontSizes: {
          standard: Math.round(DEFAULT_STANDARD_FONT_PX * factor),
          fixed: Math.round(DEFAULT_FIXED_FONT_PX * factor),
        },
      });
    }
    // Let style and layout settle before anything measures the page.
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
  }

  /** Sample the computed size of every visible text-bearing element. */
  async sampleTextSizes(selector: string | null, budget: number): Promise<TextSizeSnapshot | null> {
    return await this.currentPage.evaluate(buildTextSizeSampler(), { selector, budget });
  }

  /** Draw target-size failures and unknowns on the screenshot. */
  async annotateTargetSize(results: TargetSizeResult[]): Promise<void> {
    await this.currentPage.evaluate(buildTargetSizeAnnotateScript(), results);
  }

  /** Remove target-size annotations. */
  async clearTargetSizeAnnotations(): Promise<void> {
    await this.currentPage.evaluate(buildClearTargetSizeAnnotationsScript());
  }

  /**
   * Inject a script that runs in every page context before page scripts
   * execute. Useful for seeding localStorage before an SSR/CSR comparison;
   * without this, state-dependent hydration mismatches are invisible to a
   * clean-profile probe. Must be called after `open()` and before
   * `navigate()`.
   */
  async addInitScript(script: string): Promise<void> {
    if (!this.context) throw new Error("Browser not opened. Call open() first.");
    await this.context.addInitScript(script);
  }

  /** The error a `cookieGuard` threw, once it has stopped the session. */
  get cookieGuardFault(): unknown {
    return this.cookieFault;
  }

  private cookieFault: unknown;

  /**
   * The error from saving the live cookies to the jar at close, when that
   * save failed. Close still completes; the caller reports the lost save.
   */
  get cookieSaveFault(): unknown {
    return this.cookieSaveError;
  }

  private cookieSaveError: unknown;

  /** Run the cookie guard; on a throw, record it, tear the context down, and rethrow. */
  private async guardCookies(phase: CookieGuardPhase, url: string | null): Promise<void> {
    const guard = this.opts.cookieGuard;
    const context = this.context;
    if (!guard || !context || this.cookieFault) {
      if (this.cookieFault) throw this.cookieFault;
      return;
    }
    try {
      await guard(await context.cookies(), { phase, url });
    } catch (error) {
      this.cookieFault ??= error;
      await this.close();
      throw error;
    }
  }

  /** Snapshot all cookies in the live persistent context. */
  async cookies(): Promise<PWCookie[]> {
    if (!this.context) throw new Error("Browser not opened. Call open() first.");
    return this.context.cookies();
  }

  /**
   * Sync cookies from the live context back into the jar (if one was provided),
   * then tear everything down. Safe to call multiple times.
   */
  async close(): Promise<void> {
    if (!this.context) return;
    if (this.opts.cookieGuard && !this.cookieFault) {
      try {
        await this.guardCookies("close", null);
      } catch {
        return;
      }
    }
    if (this.opts.jar && !this.cookieFault) {
      try {
        const live = await this.context.cookies();
        this.opts.jar.merge(live.map(toJarCookie));
      } catch (error) {
        // Never block close on the cookie save, but keep the error: a save
        // that fails silently loses the session's cookies with no trace.
        this.cookieSaveError = error;
      }
    }
    await this.context.close().catch(() => {});
    this.context = null;
    this.page = null;
    this.pageIndexes.clear();
    this.pageRecency.clear();
    this.pageNavigations.clear();
    this.nextPageIndex = 0;
    this.recencyClock = 0;
    this.sessionRevision = 0;
  }
}

// ---------------------------------------------------------------------------
// Cookie shape conversion
// ---------------------------------------------------------------------------

function toPWCookie(c: JarCookie): PWCookie {
  // Playwright's PWCookie type requires sameSite to be a literal; undefined
  // is not allowed. Default to "Lax" (matches Chromium's modern default).
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: c.expires,
    httpOnly: c.httpOnly,
    secure: c.secure,
    sameSite: normalizeSameSite(c.sameSite) ?? "Lax",
  };
}

function toJarCookie(c: PWCookie): JarCookie {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: c.expires,
    httpOnly: c.httpOnly,
    secure: c.secure,
    sameSite: c.sameSite ?? undefined,
    session: c.expires <= 0,
    size: c.name.length + c.value.length,
  };
}

function normalizeSameSite(s: string | undefined): "Strict" | "Lax" | "None" | undefined {
  if (!s) return undefined;
  const lower = s.toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax") return "Lax";
  if (lower === "none") return "None";
  return undefined;
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return { text: value, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return { text: buffer.subarray(0, end).toString("utf8"), truncated: true };
}
