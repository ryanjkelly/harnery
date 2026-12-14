import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type Command, Option } from "commander";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { harnCliEntry } from "../core/cli-entry.ts";
import { resolveBinName } from "../core/config.ts";
import {
  A11Y_DEFAULT_TAGS,
  A11Y_IMPACTS as A11Y_IMPACT_ORDER,
  type A11yImpact,
  type A11yResult,
  parseA11yImpact,
} from "../lib/browser/a11y.ts";
import { splitBatchSteps } from "../lib/browser/batch-steps.ts";
import {
  CAPTURE_FIDELITY_MISMATCH_THRESHOLD,
  compareBand,
  cropNativePng,
  decideFidelity,
  type FidelityProbe,
  pngDimensions,
} from "../lib/browser/capture-fidelity.ts";
import {
  type CollectLimits,
  createPageDriver,
  createRng,
  DEFAULT_COLLECT_LIMITS,
  PACING_LIMITS,
  parseProbability,
  parseRange,
  presetNames,
  type ResolvedCollectSpec,
  randomSeed,
  resolveCollectSpec,
  runCollect,
  type ScrollPacing,
  scrollPacingFromEnv,
} from "../lib/browser/collect/index.ts";
import {
  type AssertResult,
  Browser,
  browserProxyFromEnv,
  browserProxyGateFromEnv,
  browserSandboxEnabled,
  type ContentAnnotationBox,
  type ContentChecksResult,
  type CritiqueCoverage,
  type CritiqueResult,
  type CritiqueTile,
  captureDevOverlay,
  chromeMajorFromExecutable,
  chromeVersionFromExecutable,
  DEFAULT_CRITIQUE_RUBRIC,
  type DevOverlayResult,
  type Diagnostics,
  extractObservedIp,
  installedChromeChannel,
  installedChromePath,
  type LayoutAxis,
  type LayoutLintResult,
  type OverflowResult,
  parseAssertSpec,
  type RuntsResult,
  resolveUserAgent,
  runCritique,
  type StandaloneHtmlResult,
  type TargetSizeProfile,
  type TargetSizeResult,
  tilesFromFullPage,
  type VisibilityResult,
  WEBRTC_PROXY_ONLY_ARG,
  type WidthResult,
  writeNetscapeCookieFile,
  wslHeadedLaunchArgs,
} from "../lib/browser/index.ts";
import { isWSL, preferredChromeChannel } from "../lib/browser/launch-args.ts";
import {
  allocateTileBudget,
  validatePageReviewAllocation,
} from "../lib/browser/page-review-budget.ts";
import {
  PAGE_REVIEW_CAPTURE_PLAN_SCHEMA,
  PAGE_REVIEW_MAX_TILE_BUDGET,
  type PageReviewCapturePlan,
  type PageReviewContextAllocation,
  type PageReviewSourceEvidence,
} from "../lib/browser/page-review-contracts.ts";
import {
  findPackTile,
  gateHitsFromEnvelope,
  type PageReviewCaptureFidelity,
  type PageReviewContextRecord,
  type PageReviewExpandedTileRecord,
  readPackContext,
  tileId,
  writePackContext,
  writePackExpandedTile,
} from "../lib/browser/page-review-pack.ts";
import { retainPageReviewSourceIdentity } from "../lib/browser/page-review-source.ts";
import {
  buildQaManifest,
  classifySignatures,
  type QaClassification,
  type QaContext,
  type QaManifest,
  type QaScope,
  type QaSignature,
} from "../lib/browser/qa-plan.ts";
import {
  type CritiqueReusePlan,
  DEFAULT_REUSE_MISMATCH_RATIO,
  type PersistedCritique,
  planCritiqueReuse,
  QA_CRITIQUE_CONTRACT_VERSION,
  rubricDigest,
} from "../lib/browser/qa-reuse.ts";
import { loadQaSnapshot, resolveQaBaseline, saveQaSnapshot } from "../lib/browser/qa-snapshot.ts";
import {
  allocateCaptureReservation,
  assertGatePlanStable,
  CaptureSourceChanged,
  runCaptureTransaction,
  writeCaptureTransaction,
} from "../lib/browser/review-capture-transaction.ts";
import {
  type BrowserSessionServer,
  startBrowserSessionServer,
} from "../lib/browser/session-control.ts";
import {
  readSessionStorageFile,
  SESSION_STORAGE_SNAPSHOT_EXPRESSION,
  sessionStorageInitScript,
  writeSessionStorageOrigin,
} from "../lib/browser/session-storage-file.ts";
import {
  compareTextSizes,
  parseTextScaleFactor,
  parseTextScaleSource,
  TEXT_SCALE_MIN_CHECK_FACTOR,
  type TextScaleResult,
} from "../lib/browser/text-scale.ts";
import {
  type CaptureFingerprint,
  captureThumbnailFingerprint,
  registerCaptureThumbnail,
} from "../lib/browser/thumbnail-association.ts";
import { reviewCandidateRects } from "../lib/browser/tiling.ts";
import {
  type DiffResult,
  diffAgainstBaseline,
  type SaveBaselineResult,
  saveBaseline,
} from "../lib/browser/visual-diff.ts";
import {
  clearWindowsChromeSessionTabs,
  cookiesForDomain,
  harvestDomain,
  harvestWindowsChromeCookies,
  keepWindowsChromeSession,
  stopWindowsChromeProfile,
  windowsChromePath,
  windowsChromeProfileProcesses,
  windowsLocalAppData,
  windowsPathToWsl,
  windowsPlainProfile,
  wslPathToWindows,
} from "../lib/browser/windows-chrome.ts";
import {
  type LoginSyncDeps,
  type LoginSyncResult,
  profileCookieDbMtimeMs,
  recordLoginSync,
  syncLoginCookies,
} from "../lib/browser/windows-login-sync.ts";
import { applyExtraCookies, type Cookie, CookieJar, mergeCookies } from "../lib/cookies/index.ts";
import { commandPaceGate } from "../lib/pace/index.ts";
import { registerBrowseHandoff } from "./browse-handoff.ts";

/**
 * `harn browse <url>`: Playwright-backed page navigation with shared
 * cookie jar + persistent profile + diagnostics capture for LLM
 * iteration loops.
 *
 * **Default behavior is "trio of files":** running `harn browse <url>` writes:
 *
 *   <prefix>.png    Full-page screenshot (omit with --no-screenshot)
 *   <prefix>.html   Post-JS-render serialized DOM
 *   <prefix>.json   Diagnostics: title, url, status, viewport, console
 *                    events, console errors, page errors, failed requests
 *
 * `<prefix>` defaults to `~/.cache/harnery/browse/last`. Override with
 * `--out <prefix>`.
 *
 * Print modes (`--snapshot`, `--html`, `--json`) skip file writes and
 * print to stdout instead, handy for shell pipelines like
 * `harn browse <url> --html | harn read -`.
 */

const DEFAULT_PROFILE = resolve(homedir(), ".cache", "harnery", "browser-profile");
const DEFAULT_STORE = resolve(homedir(), ".cache", "harnery", "cookies.json");
const FALLBACK_OUT_PREFIX = resolve(homedir(), ".cache", "harnery", "browse", "last");

interface BrowseOpts {
  reviewPackPlan?: boolean;
  reviewPackAllocation?: string;
  reviewPackReservation?: string;
  captureTransactionAllocation?: PageReviewContextAllocation;
  captureTransaction?: {
    attempts: Array<{ attempt: number; status: string; source_digest?: string; error?: string }>;
    source_digest?: string;
  };
  capturePlanResult?: PageReviewCapturePlan;
  captureSourceEvidence?: PageReviewSourceEvidence;
  out?: string;
  // Commander expands `--no-X` into `opts.x = false` (default true), not
  // `opts.noX`. So `--no-screenshot` toggles `screenshot`, `--no-full-page`
  // toggles `fullPage`, `--no-cookies` toggles `cookies`.
  screenshot?: boolean;
  fullPage?: boolean;
  snapshot?: boolean;
  html?: boolean;
  selector?: string;
  click?: string;
  fill?: string;
  press?: string;
  waitFor?: string;
  evaluate?: string;
  captureEvaluate?: string;
  batch?: string;
  // Scroll-and-collect mode (--collect [preset])
  collect?: string | boolean;
  collectItem?: string;
  collectKey?: string;
  collectKeyPattern?: string;
  collectField?: string[];
  collectExpand?: string | boolean;
  collectMaxItems?: string;
  collectMaxScrolls?: string;
  collectMaxSeconds?: string;
  collectIdle?: string;
  collectStep?: string;
  collectPause?: string;
  collectReadChance?: string;
  collectReadPause?: string;
  collectBackChance?: string;
  collectSeed?: string;
  collectFormat?: string;
  collectOut?: string;
  networkHar?: string;
  login?: boolean;
  syncLogin?: boolean;
  attached?: boolean;
  loginCloseFile?: string;
  detach?: boolean;
  controlFile?: string;
  headed?: boolean;
  browserArg?: string[];
  browserChannel?: string;
  userAgent?: string;
  proxyFromEnv?: boolean;
  exportCookies?: string;
  cookies?: boolean;
  pace?: boolean;
  store?: string;
  profile?: string;
  sessionStorage?: string;
  viewport?: string;
  deviceScaleFactor?: string;
  colorScheme?: string;
  waitUntil: string;
  timeout: string;
  json?: boolean;
  // Visibility / occlusion checks
  checkVisible?: string[];
  checkVisibleThreshold?: string;
  checkVisibleFail?: boolean;
  checkVisibleSampleGrid?: string;
  // Commander maps `--no-check-visible-annotate` to `checkVisibleAnnotate: false`.
  checkVisibleAnnotate?: boolean;
  // Width-fill check
  checkWidth?: string[];
  checkWidthThreshold?: string;
  checkWidthFail?: boolean;
  checkWidthAnnotate?: boolean;
  // `--check-runts [selector]`: true = whole body, string = scope selector.
  checkRunts?: boolean | string;
  checkScanNodeBudget?: string;
  checkRuntsMinChars?: string;
  checkRuntsMaxFindings?: string;
  checkRuntsFail?: boolean;
  checkRuntsAnnotate?: boolean;
  // Horizontal-overflow check
  checkOverflow?: boolean;
  checkOverflowFail?: boolean;
  checkOverflowAnnotate?: boolean;
  // Rendered-layout relation checks
  checkAlign?: string[];
  checkAlignAxis?: string;
  checkAlignThreshold?: string;
  checkAlignFail?: boolean;
  checkAlignAnnotate?: boolean;
  checkGap?: string[];
  checkGapAxis?: string;
  checkGapExpected?: string;
  checkGapThreshold?: string;
  checkGapFail?: boolean;
  checkGapAnnotate?: boolean;
  checkClip?: string[];
  checkClipThreshold?: string;
  checkClipFail?: boolean;
  checkClipAnnotate?: boolean;
  checkOverlap?: string[];
  checkOverlapThreshold?: string;
  checkOverlapFail?: boolean;
  checkOverlapAnnotate?: boolean;
  checkCrowd?: string[];
  checkCrowdMin?: string;
  checkCrowdFail?: boolean;
  checkCrowdAnnotate?: boolean;
  // Content checks (optional selector scope; true = whole body)
  checkPlaceholder?: boolean | string;
  checkPlaceholderFail?: boolean;
  checkPlaceholderAnnotate?: boolean;
  checkImages?: boolean | string;
  checkImagesTolerance?: string;
  checkImagesFail?: boolean;
  checkImagesAnnotate?: boolean;
  checkTruncation?: boolean | string;
  checkTruncationTolerance?: string;
  checkTruncationFail?: boolean;
  checkTruncationAnnotate?: boolean;
  checkContrast?: boolean | string;
  checkContrastFail?: boolean;
  checkContrastAnnotate?: boolean;
  // Vision-model critique (optional selector = semantic per-element tiling)
  checkCritique?: boolean | string;
  checkCritiqueBand?: string;
  checkCritiqueOverlap?: string;
  checkCritiqueMaxTiles?: string;
  checkCritiqueRubric?: string;
  checkCritiqueFail?: boolean;
  // Value assertions
  assert?: string[];
  assertFail?: boolean;
  // Optional selector; null means the full document. Repeatable.
  checkHit?: Array<string | null>;
  checkHitProfile?: string;
  checkHitFail?: boolean;
  checkHitAnnotate?: boolean;
  // Accessibility rule pass. Optional selector; null means the document. Repeatable.
  checkA11y?: Array<string | null>;
  checkA11yImpact?: string;
  checkA11yDisable?: string;
  checkA11yBestPractice?: boolean;
  checkA11yFail?: boolean;
  checkA11yAnnotate?: boolean;
  // Enlarged text
  textScale?: string;
  textScaleSource?: string;
  checkTextScale?: boolean | string;
  checkTextScaleFail?: boolean;
  checkTextScaleAnnotate?: boolean;
  // Visual regression
  baseline?: string;
  diff?: string;
  diffThreshold?: string;
  diffFail?: boolean;
  // Diff-aware QA planning (qa-plan.ts / qa-snapshot.ts)
  qaPlan?: boolean;
  qaSnapshot?: boolean;
  qaTarget?: string;
  qaTheme?: string;
  qaState?: string;
  qaScope?: string[];
  qaStates?: string[];
  qaReuse?: boolean;
  qaReuseThreshold?: string;
  // Page review pack capture (page-review-pack.ts): tiles + DOM to disk, no
  // vision call; the judge stage reviews the pack after the browser closed.
  reviewPack?: string;
  reviewPackContext?: string;
  reviewPackScope?: string[];

  /** Re-capture ONE existing tile of --review-pack-context at --device-scale-factor. */
  reviewPackExpand?: string;
  /** Gate-hit rectangles (`x,y,w,h` strings) whose bands are captured past the tile cap. */
  reviewPackHitRect?: string[];
  // Next.js dev-overlay capture (auto-on; --no-dev-overlay opts out)
  devOverlay?: boolean;
}

const VIEWPORT_PRESETS: Record<string, { width: number; height: number }> = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 820, height: 1180 },
  desktop: { width: 1280, height: 800 },
  hd: { width: 1920, height: 1080 },
};

// Module-scoped emit assigned by registerBrowseCommand. Same pattern as
// cookies/read: the many helper functions in this large file close over
// `emit` so action callbacks stay concise.
let emit: EmitContext;
let browseBinName = "harn";

export function registerBrowseCommand(
  program: Command,
  emitParam: EmitContext,
  context?: HarneryProgramContext,
  binName = resolveBinName(),
): void {
  emit = emitParam;
  // HARNERY_BIN outranks the program's own name, as in resolveBinName(): a
  // detached sign-in runs Harnery's entry on a host's behalf and must still
  // print the host's command name.
  browseBinName = process.env.HARNERY_BIN?.trim() || binName;
  const browse = program
    .command("browse <url>")
    .description(
      "Headless Chromium with persistent profile + cookie jar. Default writes a trio of files (last.png, last.html, last.json) for the LLM iteration loop; --snapshot/--html/--json switch to stdout-print mode.",
    )
    .option(
      "--out <prefix>",
      "Output prefix for the trio (writes <prefix>.png, .html, .json). Defaults to ~/.cache/harnery/browse/last.",
    )
    .option("--no-screenshot", "Skip the .png in the trio (DOM + JSON only)")
    .option("--no-full-page", "Capture only the viewport, not the full scrollable page")
    .option("--snapshot", "Print body innerText to stdout (skips file writes)")
    .option(
      "--html",
      `Print raw outer HTML to stdout (skips file writes; pair with \`${binName} read -\`)`,
    )
    .option("--json", "Print full JSON envelope to stdout (skips file writes)")
    .option("--selector <css>", "Scope --html / --snapshot to one element")
    .option("--click <selector>", "Click this selector after navigation")
    .option("--fill <selector=>value>", "Fill an input: 'input[name=q]=>hello' (separator is `=>`)")
    .option("--press <key>", "Press a key after navigation/fill (e.g., Enter)")
    .option("--wait-for <selector>", "Wait for this selector before capturing output")
    .option(
      "--evaluate <js>",
      "Run JS in the page context after navigation; result printed to stdout",
    )
    .option(
      "--capture-evaluate <js>",
      "In trio mode, evaluate JS inside the exact screenshot viewport immediately before capture; result is written as captureEval",
    )
    .option(
      "--batch <steps>",
      "Run multiple steps in one session, semicolon-separated. Each step is one of: " +
        "`click <selector>`, `fill <selector=>value>`, `press <key>`, `wait <selector|ms>`, `eval <js>`, `reload`. " +
        'Example: `--batch "click button; wait 1500; reload; wait 3000"`. `reload` preserves sessionStorage + cookies, which is how to repro sessionStorage-restored UI state. ' +
        "An `eval` step keeps semicolons inside JS quotes and (), [], {}; `\\;` is always a literal semicolon.",
    )
    .option(
      "--collect [preset]",
      "Scroll an infinite feed like a reader and collect every item that passes through the DOM, " +
        `de-duplicated, as JSON. Presets: ${presetNames().join(", ")} (default generic). ` +
        "Skips the trio, checks and --evaluate; runs after --wait-for and --batch.",
    )
    .option("--collect-item <css>", "Item selector (overrides the preset's).")
    .option(
      "--collect-key <extractor>",
      "Dedupe key extractor, <selector>[@attr] inside the item. Default: the preset key, else the " +
        "first permalink-like link, else a hash of the item text.",
    )
    .option("--collect-key-pattern <regex>", "Regex a link must match to count as a permalink key.")
    .option(
      "--collect-field <name=extractor>",
      "Add or override a field: name=<selector>[@attr]. name[]= collects every match. Empty selector " +
        "or :scope is the item itself; no @attr reads visible text (repeatable).",
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option(
      "--collect-expand [selector]",
      "Click 'show more' buttons inside visible items before harvesting (preset selector by default). " +
        "At most 3 per step and 50 per run; links and action buttons are never clicked.",
    )
    .option("--collect-max-items <n>", "Stop after this many unique items.")
    .option("--collect-max-scrolls <n>", "Stop after this many scroll steps (default 60).", "60")
    .option("--collect-max-seconds <n>", "Stop after this much wall time (default 300).", "300")
    .option(
      "--collect-idle <n>",
      "Stop after this many steps with no new items and no page growth (default 5).",
      "5",
    )
    .option(
      "--collect-step <min-max>",
      "Scroll distance per step as a viewport fraction (default 0.6-1.1; env HARNERY_COLLECT_STEP).",
    )
    .option(
      "--collect-pause <min-max>",
      "Pause after each step in ms (default 1200-3500; env HARNERY_COLLECT_PAUSE_MS).",
    )
    .option(
      "--collect-read-chance <p>",
      "Chance of a longer reading pause per step (default 0.12).",
    )
    .option("--collect-read-pause <min-max>", "Reading pause in ms (default 4000-9000).")
    .option(
      "--collect-back-chance <p>",
      "Chance a step starts with a small scroll back up (default 0.08).",
    )
    .option(
      "--collect-seed <n>",
      "Seed for the scroll schedule; the envelope reports the seed used.",
    )
    .option(
      "--collect-format <format>",
      "json (envelope, default) or jsonl (one item per line).",
      "json",
    )
    .option("--collect-out <path>", "Write the collection to this file instead of stdout.")
    .option("--network-har <path>", "Record network traffic to a HAR file (finalized on close)")
    .option(
      "--viewport <preset|WxH>",
      "Viewport: mobile (390x844), tablet (820x1180), desktop (1280x800), hd (1920x1080), or explicit '1920x1080'. Default: real window in headed mode, desktop in headless mode",
    )
    .option(
      "--color-scheme <scheme>",
      "Emulate prefers-color-scheme for the whole session: light | dark. " +
        "Renders theme-aware pages in that scheme without page-specific toggles. " +
        "Absent = browser default (unchanged behavior).",
    )
    .option(
      "--login",
      "Open the URL in the installed Google Chrome with nothing attached (no DevTools protocol, no " +
        "Playwright) so a person can sign in; under WSL this is the Windows host's Chrome on a dedicated " +
        "sign-in profile. Sign in, then close the window or create the --login-close-file; later browse " +
        "and browse-session runs reuse the cookies, and the site's own cookies are copied into the " +
        "cookie store so fetch is signed in too (HARNERY_BROWSER_LOGIN_SYNC=off skips the copy outside " +
        "WSL). Under WSL the profile can also stay in use as an " +
        "ordinary browser: each headless browse copies the target site's cookies from it when it changed " +
        "and is closed, and an open profile is left alone (see --sync-login). Sites cannot tell this " +
        "window from the person's own browser.",
    )
    .option(
      "--sync-login",
      "WSL only: copy the URL's site cookies from the Windows sign-in profile into the cookie store " +
        "now, then exit without loading the page. Refuses while Chrome is open on that profile.",
    )
    .option(
      "--attached",
      "With --login: open an automation-controlled Chrome that this process and --control-file can drive. " +
        "Sites can detect it and may lock the account, so use it only for agent-driven headed sessions on " +
        "sites you own. Never use it to sign in to a third-party account.",
    )
    .option(
      "--login-close-file <path>",
      "With --login, wait for this file instead of terminal Enter, then remove it and close cleanly",
    )
    .option(
      "--detach",
      "With --login: return as soon as the sign-in window is open, printing a sentence to tell the " +
        "person, a close file, and a log. A background process waits for the window to close, copies " +
        "the cookies as usual, and writes its report to the log. For agents, whose commands must not " +
        "wait on a person.",
    )
    .option(
      "--control-file <path>",
      "With --login --attached, publish an owner-only descriptor for repeated browse-session control",
    )
    .option(
      "--headed",
      "Automation-controlled headed window for scripted visual checks that need Playwright (batch steps, assertions, HAR, viewport). " +
        "To show a page to a person, give them a link; to work in their own browser, use the computer command (harn-computer skill). Not for signing in; use --login.",
    )
    .option(
      "--browser-channel <name>",
      "Browser to launch: chrome | chrome-beta | msedge | chromium. Headed launches (--login, --headed) " +
        "default to the installed Google Chrome with the automation signals removed, because the bundled " +
        '"Chrome for Testing" build advertises itself and sign-in flows refuse clicks; chromium forces the ' +
        "bundled build. HARNERY_BROWSER_CHANNEL sets the default machine-wide.",
    )
    .option(
      "--user-agent <ua|auto|native>",
      "User agent to present. Default: a normal Windows (or macOS on a Mac) Chrome user agent at the launched " +
        "Chrome's major version, stored at ~/.cache/harnery/user-agent.json and reused by every surface; never " +
        "Linux, never HeadlessChrome. A string rewrites the store, auto refreshes it, native uses the browser's own. " +
        "HARNERY_BROWSER_UA overrides for one environment.",
    )
    .option(
      "--browser-arg <flag>",
      "Extra Chromium launch flag, passed straight to the browser (repeatable). " +
        "e.g. --browser-arg --disable-gpu. Also settable machine-wide via the " +
        "HARNERY_BROWSER_ARGS env var (whitespace-separated). Under WSL, set " +
        "HARNERY_BROWSER_WSL_DISABLE_GPU=1 to add --disable-gpu when a headed window paints blank; " +
        "it is off by default because software WebGL is a bot tell.",
      (value: string, prev: string[] = []) => [...prev, value],
      [] as string[],
    )
    .option(
      "--proxy-from-env",
      "Pass HTTP(S)_PROXY to Playwright as an authenticated browser proxy. " +
        "Credentials stay in the child environment, never command arguments. " +
        "When the host also injects the HARNERY_BROWSER_PROXY_* gate variables, " +
        "the expected IP is verified before the requested URL opens.",
    )
    .option("--no-cookies", "Skip cookie-jar attach and persist")
    .option(
      "--no-pace",
      "Skip the human-pace gap (3 to 9 s) between page loads of the same site for this run. " +
        "HARNERY_PACE=off disables it machine-wide; local and private hosts never wait.",
    )
    .option("--store <path>", `Cookie store path (default ${DEFAULT_STORE})`)
    .option("--profile <dir>", `Persistent Chromium profile dir (default ${DEFAULT_PROFILE})`)
    .option(
      "--session-storage <file>",
      "Restore sessionStorage for the page's origin from this JSON file before any page script runs, and save it back on close. " +
        "Chromium never keeps sessionStorage in a profile, so this lets a series of runs keep tab state (a chat session, a wizard step) the way one visitor's tab would.",
    )
    .option(
      "--export-cookies <path>",
      "Write live profile cookies as an owner-only Netscape cookies.txt file on close",
    )
    .option(
      "--wait-until <strategy>",
      "Navigation wait strategy: load | domcontentloaded | networkidle | commit",
      "load",
    )
    .option("--timeout <ms>", "Navigation timeout in milliseconds", "30000")
    .option(
      "--check-visible <selector>",
      "Run an occlusion check on this selector after navigation + batch. " +
        "Samples a 3×3 grid inside the element's bounding rect, reports " +
        "`visibleRatio` + the dominant occluder in the JSON envelope, and " +
        "(by default) overlays green/red/amber boxes on the screenshot. " +
        "Repeat the flag for multiple targets.",
      (value: string, prev: string[] = []) => [...prev, value],
      [] as string[],
    )
    .option(
      "--check-visible-threshold <num>",
      "visibleRatio threshold below which a target is considered occluded " +
        "(0–1, default 0.9). Used by the screenshot annotation color + by " +
        "--check-visible-fail.",
      "0.9",
    )
    .option(
      "--check-visible-fail",
      "Exit non-zero if any --check-visible target falls below threshold. " +
        "Use in deploy scripts to break the build on UI regressions.",
    )
    .option(
      "--check-visible-sample-grid <n>",
      "Grid size for occlusion sampling (n×n points). Default 3 (9 samples).",
      "3",
    )
    .option(
      "--no-check-visible-annotate",
      "Skip drawing target + occluder boxes on the screenshot (JSON still emitted).",
    )
    .option(
      "--check-width <selector>",
      "Assert this selector's bounding rect width is at least --check-width-threshold " +
        "of the viewport. Catches the class of mobile-layout bug where a table or card " +
        "sits at e.g. 85% viewport fill because of stacked padding. Repeat the flag for " +
        "multiple targets. Reports viewportFill + parentFill in the JSON envelope.",
      (value: string, prev: string[] = []) => [...prev, value],
      [] as string[],
    )
    .option(
      "--check-width-threshold <ratio>",
      "viewportFill threshold below which a target is considered too-narrow (0–1, default 0.9). " +
        "Used by the screenshot annotation color + by --check-width-fail.",
      "0.9",
    )
    .option(
      "--check-width-fail",
      "Exit non-zero if any --check-width target falls below threshold.",
    )
    .option(
      "--no-check-width-annotate",
      "Skip drawing width-check boxes on the screenshot (JSON still emitted).",
    )
    .option(
      "--check-overflow",
      "Assert the document has no horizontal overflow (document.scrollWidth <= window.innerWidth). " +
        "Surfaces protruding elements in the JSON envelope and annotates them on the screenshot. " +
        "Catches the class of mobile-layout bug where a nav/table overflows the viewport edge.",
    )
    .option(
      "--check-overflow-fail",
      "Run --check-overflow and exit 2 if horizontal overflow is detected.",
    )
    .option(
      "--no-check-overflow-annotate",
      "Skip drawing overflow annotations on the screenshot (JSON still emitted).",
    )
    .option(
      "--check-runts [selector]",
      "Scan text blocks for runts (a single word alone on a block's last visual line) " +
        "by counting words on the last line via per-word Range rects — width thresholds " +
        "miss narrow-column runts. Optional selector scopes the sweep (default: whole body). " +
        "Atomic tokens (URLs, emails, phone numbers) are excluded. Reports hits in the JSON " +
        "envelope under `runts` and annotates them on the screenshot.",
    )
    .option(
      "--check-runts-min-chars <n>",
      "Minimum block text length to scan (default 40; smaller labels can't meaningfully wrap).",
      "40",
    )
    .option(
      "--check-runts-max-findings <n>",
      "Maximum runt findings to retain (integer 1..5000, default 50). Reaching the limit " +
        "still marks the sweep incomplete; the separate 5000-block scan cap is unchanged.",
      "50",
    )
    .option(
      "--check-runts-fail",
      "Run a document-wide runt check when needed; exit 2 on a runt, missing scope, or incomplete sweep.",
    )
    .option(
      "--no-check-runts-annotate",
      "Skip drawing runt boxes on the screenshot (JSON still emitted).",
    )
    .option(
      "--check-align <selector>",
      "Check rendered child-content alignment inside this container (repeatable).",
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option("--check-align-axis <axis>", "Alignment axis: auto | x | y (default auto).", "auto")
    .option(
      "--check-align-threshold <px>",
      "Maximum rendered-center drift in CSS pixels (default 2).",
      "2",
    )
    .option(
      "--check-align-fail",
      "Exit 2 when an alignment target fails, is unknown, or is missing.",
    )
    .option("--no-check-align-annotate", "Skip alignment screenshot annotations.")
    .option(
      "--check-gap <selector>",
      "Check adjacent rendered gaps inside this container (repeatable).",
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option("--check-gap-axis <axis>", "Gap axis: auto | x | y (default auto).", "auto")
    .option(
      "--check-gap-expected <px>",
      "Expected gap in CSS pixels. Without it, groups of 3+ infer the median gap.",
    )
    .option("--check-gap-threshold <px>", "Maximum gap deviation in CSS pixels (default 2).", "2")
    .option("--check-gap-fail", "Exit 2 when a gap target fails, is unknown, or is missing.")
    .option("--no-check-gap-annotate", "Skip gap screenshot annotations.")
    .option(
      "--check-clip <selector>",
      "Check every matching container for descendant boxes or text paint leaving its " +
        "rectangular clipping chain or nearest block parent (repeatable).",
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option(
      "--check-clip-threshold <px>",
      "Allowed rectangular overrun in CSS pixels (default 0).",
      "0",
    )
    .option("--check-clip-fail", "Exit 2 when a clip target fails, is unknown, or is missing.")
    .option("--no-check-clip-annotate", "Skip clip screenshot annotations.")
    .option(
      "--check-overlap <selector>",
      "Check measurable in-flow siblings for unintended overlap (repeatable).",
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option(
      "--check-overlap-threshold <px>",
      "Allowed overlap depth on either axis in CSS pixels (default 0).",
      "0",
    )
    .option(
      "--check-overlap-fail",
      "Exit 2 when an overlap target fails, is unknown, or is missing.",
    )
    .option("--no-check-overlap-annotate", "Skip overlap screenshot annotations.")
    .option(
      "--check-crowd <selector>",
      "Flag adjacent card panels (full border, modest corner radius, or box-shadow) " +
        "that touch or nearly touch. Also treats wrappers that contain panels as " +
        "peers, measuring the nearest face panels inside them so a card-grid " +
        "flush against the next card is caught. Walks the whole subtree under the " +
        "selector, so one --check-crowd .wrap catches nested cases. Fills the gap " +
        "between --check-overlap (needs a 2D intersection) and --check-gap (flags " +
        "uneven spacing, so a uniformly-flush stack passes). Repeatable.",
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option(
      "--check-crowd-min <px>",
      "Minimum acceptable edge gap between adjacent panel faces in CSS px (default 6). " +
        "Pairs closer than this are flagged; negative separation (overlap) always flags.",
      "6",
    )
    .option("--check-crowd-fail", "Exit 2 when a crowd target fails, is unknown, or is missing.")
    .option("--no-check-crowd-annotate", "Skip crowd screenshot annotations.")
    .option(
      "--check-scan-node-budget <n>",
      "Explicit geometry/content traversal budget per scope (1–100000 nodes). Omit to keep each rule's existing limit; incomplete scans remain unknown.",
    )
    .option(
      "--check-placeholder [selector]",
      "Scan rendered text for unrendered template tokens and bound-value tells: " +
        "JS template literals, `{{x}}` handlebars, `[object Object]`, `Invalid Date`, " +
        "`NaN`, or an element whose whole text is literally 'undefined' / 'null'. Optional selector " +
        "scopes the sweep (default: whole body). Catches the most common generation " +
        "bug on funnels and reports. Do not point it at a page that documents template " +
        "syntax in prose.",
    )
    .option(
      "--check-placeholder-fail",
      "Run a document-wide placeholder check when needed; exit 2 if the result does not pass.",
    )
    .option("--no-check-placeholder-annotate", "Skip placeholder screenshot annotations.")
    .option(
      "--check-images [selector]",
      "Audit <img> elements for load + aspect health: a failed load (naturalWidth 0), " +
        "a still-loading image, or a stretched image (rendered aspect ratio far from the " +
        "intrinsic one, with an object-fit that does not correct it). Optional selector " +
        "scopes the sweep (default: whole body).",
    )
    .option(
      "--check-images-tolerance <ratio>",
      "Aspect-ratio deviation above which an image counts as stretched (0–1, default 0.1 = 10%).",
      "0.1",
    )
    .option(
      "--check-images-fail",
      "Run a document-wide image check when needed; exit 2 if the result does not pass.",
    )
    .option("--no-check-images-annotate", "Skip image screenshot annotations.")
    .option(
      "--check-truncation [selector]",
      "Flag text actively cut off by an ellipsis or -webkit-line-clamp — the author asked " +
        "to truncate AND the content overflows. High precision: it does not flag plain " +
        "overflow:hidden clips. Optional selector scopes the sweep (default: whole body).",
    )
    .option(
      "--check-truncation-tolerance <px>",
      "Overflow past the clip box, in CSS px, above which truncation counts (default 2).",
      "2",
    )
    .option(
      "--check-truncation-fail",
      "Run a document-wide truncation check when needed; exit 2 if the result does not pass.",
    )
    .option("--no-check-truncation-annotate", "Skip truncation screenshot annotations.")
    .option(
      "--check-contrast [selector]",
      "Flag rendered text below the WCAG AA contrast ratio (4.5:1 normal, 3:1 large) against " +
        "its effective background. Runs at whatever theme the page is in, so toggle the theme " +
        "with --batch to cover light and dark. Text over an image or gradient is reported as " +
        "`unknown`, not failed. Optional selector scopes the sweep (default: whole body).",
    )
    .option(
      "--check-contrast-fail",
      "Run a document-wide contrast check when needed; exit 2 on fail, unknown, or a missing scope.",
    )
    .option("--no-check-contrast-annotate", "Skip contrast screenshot annotations.")
    .option(
      "--check-critique [selector]",
      "Hand the rendered page to a vision model for a visual-defect review, tile by " +
        "tile. Catches the long tail heuristic checks can't enumerate. Default tiling " +
        "cuts the page into overlapping vertical bands; pass a selector to tile one " +
        "screenshot per matching element (semantic tiling). Requires the host to inject " +
        "a critiqueProvider (harnery ships no model client) — without one the check " +
        "reports `skipped`. Findings land under `critique` in the JSON envelope.",
    )
    .option("--check-critique-band <px>", "Band height for default tiling (default 1400).", "1400")
    .option(
      "--check-critique-overlap <px>",
      "Vertical overlap between bands so a finding at a seam stays visible (default 120).",
      "120",
    )
    .option(
      "--check-critique-max-tiles <n>",
      `Cap on tiles sent to the model, to bound cost (default 24, at most ${PAGE_REVIEW_MAX_TILE_BUDGET}).`,
      "24",
    )
    .option("--check-critique-rubric <text>", "Override the default critique rubric.")
    .option(
      "--check-critique-fail",
      "Run a whole-page critique when needed; exit 2 unless the critique conclusively passes.",
    )
    .option(
      "--assert <expr>",
      "Assert a page value (repeatable). Grammar: '<op> <selector> => <expected>', where op is " +
        "text (trimmed text equals), contains (text includes), matches (text matches a regex), " +
        "count (match count vs a number or >=/<=/>/< comparator), exists / absent (no => needed). " +
        "e.g. --assert 'text h1 => Welcome' --assert 'count .card => >=3' --assert 'absent .error'.",
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option("--assert-fail", "Exit 2 if any --assert fails; requires at least one --assert.")
    .addOption(
      optionalSelectorOption(
        "--check-hit [selector]",
        "Check pointer-target size and spacing in the document or optional scope (repeatable).",
      ),
    )
    .option(
      "--check-hit-profile <profile>",
      "Target profile: wcag-aa (24px) | comfortable (44px).",
      "wcag-aa",
    )
    .option(
      "--check-hit-fail",
      "Run a document-wide target-size check when needed; exit 2 when it fails or is incomplete.",
    )
    .option("--no-check-hit-annotate", "Skip target-size screenshot annotations.")
    .addOption(
      optionalSelectorOption(
        "--check-a11y [selector]",
        "Run the WCAG 2.x A/AA accessibility rules (labels, alt text, page language, ARIA, " +
          "contrast, target size, zoom locks) on the document or optional scope (repeatable). An " +
          "automated rule pass, not a full audit: keyboard order and focus traps still need a check.",
      ),
    )
    .option(
      "--check-a11y-impact <level>",
      "Lowest violation impact that fails the check: minor | moderate | serious | critical.",
      "minor",
    )
    .option(
      "--check-a11y-disable <rules>",
      "Comma-separated rule ids to skip, e.g. color-contrast when --check-contrast already runs.",
    )
    .option(
      "--check-a11y-best-practice",
      "Also run the engine's best-practice rules (heading order, landmarks, one main heading).",
    )
    .option(
      "--check-a11y-fail",
      "Run a document-wide accessibility check when needed; exit 2 on a failing violation.",
    )
    .option("--no-check-a11y-annotate", "Skip accessibility screenshot annotations.")
    .option(
      "--text-scale <factor>",
      "Enlarge text by this factor (1-4; 2 = 200%) after the page loads and any interactions. " +
        "--evaluate, every check, the screenshot and the snapshot see the enlarged page.",
    )
    .option(
      "--text-scale-source <source>",
      "How text is enlarged: browser (the browser default font size; scales rem, em and " +
        "inherited sizes on any page) | os (the operating-system text scale; applies only to " +
        'pages with <meta name="text-scale" content="scale">).',
      "browser",
    )
    .option(
      "--check-text-scale [selector]",
      "Report text that did not grow under --text-scale (default factor 2) in the document or " +
        "optional scope, with the root font size and the text-scale meta tag.",
    )
    .option(
      "--check-text-scale-fail",
      "Run the text-scale check when needed; exit 2 when any visible text did not grow.",
    )
    .option("--no-check-text-scale-annotate", "Skip text-scale screenshot annotations.")
    .option(
      "--baseline <name>",
      "Save the captured screenshot as a named baseline at " +
        "~/.cache/harnery/visual-baselines/<name>.png. Use --diff <name> later to " +
        "compare future captures against it (visual-regression check).",
    )
    .option(
      "--diff <name>",
      "Pixel-diff the captured screenshot against the named baseline. Writes " +
        "the diff PNG next to the screenshot, reports mismatchedPixels + " +
        "similarity in the JSON envelope.",
    )
    .option(
      "--diff-threshold <ratio>",
      "mismatchRatio (mismatchedPixels / totalPixels) below which the diff is " +
        "considered a match (0–1, default 0.01 = 1%).",
      "0.01",
    )
    .option(
      "--diff-fail",
      "Exit non-zero if --diff mismatchRatio exceeds --diff-threshold; requires --diff.",
    )
    .option(
      "--qa-plan",
      "Classify this render against the persisted QA baseline and emit a review manifest " +
        "(change class, scope selectors, required contexts, provider-call ceiling) under " +
        "`qaPlan` in the JSON envelope — BEFORE any vision spend. Text/data-only edits plan " +
        "zero model calls; ambiguity widens, never narrows. Baseline comes from the snapshot " +
        "store (seed one with --qa-snapshot); no baseline classifies as `unknown`.",
    )
    .option(
      "--qa-snapshot",
      "Persist this render (signature + DOM + full-page screenshot) as the QA baseline for the " +
        "target + context, replacing any prior snapshot atomically. Run it on a page state you " +
        "trust — typically right after a passing QA run — so the next --qa-plan inherits its " +
        "baseline for free.",
    )
    .option(
      "--qa-target <key>",
      "Override the snapshot-store key (default: the url argument). Lets a production render " +
        "seed the baseline for a local file/route: browse the prod URL with --qa-snapshot " +
        "--qa-target <local-target>, then --qa-plan the local target.",
    )
    .option(
      "--qa-theme <theme>",
      "Context label for the QA snapshot store: light | dark (default light). Labels the " +
        "stored/compared context; it does not switch the page's rendered theme.",
      "light",
    )
    .option(
      "--qa-state <name>",
      "Context state label for the QA snapshot store (default 'default').",
      "default",
    )
    .option(
      "--qa-scope <selector>",
      "Explicit scope selector from the producing task (repeatable) — resolution-order rung 1; " +
        "overrides lifted anchors in the --qa-plan manifest.",
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option(
      "--qa-states <names>",
      "Comma-separated interaction states to review (promotes the plan to interaction-state).",
      (value: string) =>
        value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
    )
    .option(
      "--qa-reuse",
      "Reuse the baseline run's critique verdicts for tiles whose pixels provably didn't " +
        "change (band-diff against the persisted --qa-snapshot screenshot; strict mismatch " +
        "threshold). Only clean regions are reused — a region with baseline findings or any " +
        "pixel drift is always re-reviewed. Requires --check-critique; misses degrade to a " +
        "full fresh review, never an error. Stats land under `qaReuse` in the JSON envelope.",
    )
    .option(
      "--qa-reuse-threshold <ratio>",
      "Band-diff mismatch ratio at or below which a clean tile region is reused " +
        `(default ${DEFAULT_REUSE_MISMATCH_RATIO}; lower it toward 0 for stricter reuse).`,
    )
    .option(
      "--review-pack <dir>",
      "Capture this render into a page review pack at <dir> (contexts/<id>/: full-page " +
        "screenshot, critique tiles as PNG files, serialized DOM, QA signature) and make no " +
        "vision call. A judge stage (`review-pack judge`, or qa-run) reviews the tiles from disk " +
        "after every browser has closed. Tiling knobs are the --check-critique-* flags.",
    )
    .option(
      "--review-pack-plan",
      "Emit all native capture candidates and gate associations without capturing tiles. " +
        "With --out, retain private source identity inputs beside the output for diagnostics.",
    )
    .option(
      "--review-pack-allocation <json-file>",
      "Capture exactly the selected IDs in a verified context allocation.",
    )
    .option(
      "--review-pack-reservation <json-file>",
      "Reserve the preliminary allocation's tile count, then rerun supplied gates and allocate against the same page before capture. Full source checks and native coverage remain required.",
    )
    .option(
      "--review-pack-context <id>",
      "Context id inside the pack (default <viewport>-<theme>-<state> from --viewport, " +
        "--qa-theme, --qa-state).",
    )
    .option(
      "--review-pack-scope <selector>",
      "Also tile one screenshot per element matching <selector> into the pack (repeatable).",
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option(
      "--review-pack-expand <tile-id>",
      "Instead of capturing a context, re-render ONE existing tile of --review-pack-context " +
        "(e.g. T012) at --device-scale-factor and write it beside the original as " +
        "tiles/<tile>@<dpr>x.png. Existing tiles are untouched.",
    )
    .option(
      "--review-pack-hit-rect <x,y,w,h>",
      "Document-space rectangle (integer px) a deterministic gate already flagged. " +
        "Intersecting bands are prioritized within the hard tile cap " +
        `(repeatable, at most ${REVIEW_PACK_HIT_RECT_MAX}).`,
      (value: string, previous: string[] = []) => [...previous, value],
      [] as string[],
    )
    .option(
      "--device-scale-factor <n>",
      "Device scale factor for the browser context (default 1). 2 renders every screenshot " +
        "at twice the pixels; pair with --review-pack-expand for a sharper look at one tile.",
    )
    .option(
      "--no-dev-overlay",
      "Skip auto-capture of Next.js dev-overlay issues. Default: capture every queued error (kind/code/message/stack) when a <nextjs-portal> shadow root is present. Necessary because Next.js 16 + React 19 route hydration errors + most React warnings through onCaughtError → next-devtools' errorQueue, NOT through console.error, so Playwright's standard listener doesn't see them. Surfaces them in the JSON envelope under `devOverlay`.",
    )
    .action(async (url: string, opts: BrowseOpts) => {
      try {
        await runBrowse(url, opts, context);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        emit.error({ code: "browse_error", message: msg });
        process.exit(1);
      }
    });
  registerBrowseHandoff(browse, emitParam, context);
}

async function runBrowse(
  url: string,
  opts: BrowseOpts,
  context: HarneryProgramContext | undefined,
): Promise<void> {
  normalizeCheckFailOptions(opts);
  const alignAxis = parseLayoutAxis(opts.checkAlignAxis ?? "auto", "--check-align-axis");
  const gapAxis = parseLayoutAxis(opts.checkGapAxis ?? "auto", "--check-gap-axis");
  const alignThreshold = parseNonNegativeNumber(
    opts.checkAlignThreshold ?? "2",
    "--check-align-threshold",
  );
  const gapThreshold = parseNonNegativeNumber(
    opts.checkGapThreshold ?? "2",
    "--check-gap-threshold",
  );
  const gapExpected =
    opts.checkGapExpected === undefined
      ? null
      : parseNonNegativeNumber(opts.checkGapExpected, "--check-gap-expected");
  const clipThreshold = parseNonNegativeNumber(
    opts.checkClipThreshold ?? "0",
    "--check-clip-threshold",
  );
  const overlapThreshold = parseNonNegativeNumber(
    opts.checkOverlapThreshold ?? "0",
    "--check-overlap-threshold",
  );
  const crowdMin = parseNonNegativeNumber(opts.checkCrowdMin ?? "6", "--check-crowd-min");
  const scanNodeBudget =
    opts.checkScanNodeBudget === undefined
      ? undefined
      : parsePositiveInt(opts.checkScanNodeBudget, "--check-scan-node-budget");
  if (
    scanNodeBudget !== undefined &&
    (!Number.isSafeInteger(scanNodeBudget) || scanNodeBudget > 100_000)
  ) {
    throw new Error("--check-scan-node-budget must be an integer from 1 to 100000.");
  }
  const runtsMaxFindings = parsePositiveInt(
    opts.checkRuntsMaxFindings ?? "50",
    "--check-runts-max-findings",
  );
  if (runtsMaxFindings > 5000) {
    throw new Error("--check-runts-max-findings must be an integer from 1 to 5000.");
  }
  const hitProfile = parseTargetSizeProfile(opts.checkHitProfile ?? "wcag-aa");
  const a11yImpact: A11yImpact = parseA11yImpact(opts.checkA11yImpact ?? "minor");
  const a11yDisabled = (opts.checkA11yDisable ?? "")
    .split(",")
    .map((rule) => rule.trim())
    .filter(Boolean);
  const textScaleSource = parseTextScaleSource(opts.textScaleSource ?? "browser");
  const textScaleFactor =
    opts.textScale !== undefined
      ? parseTextScaleFactor(opts.textScale)
      : opts.checkTextScale !== undefined
        ? 2
        : undefined;
  if (
    opts.checkTextScale !== undefined &&
    textScaleFactor !== undefined &&
    textScaleFactor < TEXT_SCALE_MIN_CHECK_FACTOR
  ) {
    throw new Error(
      `--check-text-scale needs --text-scale ${TEXT_SCALE_MIN_CHECK_FACTOR} or more; smaller ` +
        "factors cannot separate growth from rounding",
    );
  }

  // Commander: `--no-cookies` turns `opts.cookies` into `false`. Default is `true`.
  const jar =
    opts.cookies === false
      ? null
      : new CookieJar({ path: opts.store ?? DEFAULT_STORE, source: "harn-browse" });
  if (jar) applyExtraCookies(url, jar, context?.extraCookies);
  const loginMode = resolveLoginMode(opts);
  const headed = loginMode === "attached" || opts.headed;
  const viewport = parseViewport(opts.viewport ?? "desktop");
  const deviceScaleFactor = parseDeviceScaleFactor(opts.deviceScaleFactor);
  if (opts.reviewPackAllocation && !opts.reviewPack) {
    throw new Error("--review-pack-allocation requires --review-pack <dir>.");
  }
  if (
    opts.reviewPackReservation &&
    (!opts.reviewPack || opts.reviewPackAllocation || opts.reviewPackExpand || opts.checkCritique)
  ) {
    throw new Error(
      "--review-pack-reservation requires an ordinary --review-pack capture without allocation, expansion or inline critique.",
    );
  }
  if (opts.reviewPackExpand !== undefined) {
    if (opts.reviewPack === undefined || opts.reviewPackContext === undefined) {
      throw new Error(
        "--review-pack-expand requires --review-pack <dir> and --review-pack-context <id>.",
      );
    }
  }
  // Malformed hit rects fail here, before a browser launches.
  parseReviewPackHitRects(opts.reviewPackHitRect);
  let colorScheme: "light" | "dark" | undefined;
  if (opts.colorScheme !== undefined) {
    if (opts.colorScheme !== "light" && opts.colorScheme !== "dark") {
      throw new Error(`--color-scheme must be light or dark (got: ${opts.colorScheme}).`);
    }
    colorScheme = opts.colorScheme;
  }
  const proxy = opts.proxyFromEnv ? browserProxyFromEnv() : undefined;
  const proxyGate = opts.proxyFromEnv ? browserProxyGateFromEnv() : null;
  const loginCloseFile = opts.loginCloseFile ? resolve(opts.loginCloseFile) : null;
  if (loginCloseFile && existsSync(loginCloseFile)) {
    throw new Error(
      `Login close signal already exists at ${loginCloseFile}. Remove the stale file before launching.`,
    );
  }

  if (opts.syncLogin) {
    if (opts.login) throw new Error("--sync-login cannot run with --login.");
    if (!jar) throw new Error("--sync-login needs the cookie store; drop --no-cookies.");
    runSyncLogin(url, jar.path);
    return;
  }

  const collectPlan = opts.collect ? buildCollectPlan(opts) : null;

  if (opts.detach) {
    if (loginMode !== "plain") throw new Error("--detach requires --login without --attached.");
    await runDetachedLogin(url, opts, loginCloseFile);
    return;
  }

  const pace = commandPaceGate(opts.pace !== false, (message) => emit.log(message, "info"));
  if (loginMode === "plain") {
    const plainExecutable = installedChromePath();
    const plainUa = resolveUserAgent({
      requested: opts.userAgent,
      env: process.env.HARNERY_BROWSER_UA,
      chromeMajor: plainExecutable ? chromeMajorFromExecutable(plainExecutable) : undefined,
    });
    await pace?.before(url);
    if (useWindowsPlainLogin()) {
      await runWindowsPlainLogin(url, opts.store ?? DEFAULT_STORE, loginCloseFile, emit);
      return;
    }
    const profileDir = opts.profile ?? DEFAULT_PROFILE;
    await runPlainLogin(url, profileDir, loginCloseFile, plainUa, emit);
    if (jar) await copyPlainLoginCookies(url, profileDir, jar.path);
    return;
  }

  if (jar && loginMode === "none") autoSyncLoginCookies(url, jar.path);

  const channel = resolveBrowserChannel(opts, Boolean(headed));
  const userAgent = resolveUserAgent({
    requested: opts.userAgent,
    env: process.env.HARNERY_BROWSER_UA,
    chromeMajor: launchedChromeMajor(channel),
  });
  const cookieGuard = context?.cookieGuard?.();
  const browser = new Browser({
    profileDir: opts.profile ?? DEFAULT_PROFILE,
    headed,
    jar,
    viewport: headed && !opts.viewport ? null : viewport,
    ...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
    ...(colorScheme ? { colorScheme } : {}),
    navigationTimeout: Number.parseInt(opts.timeout, 10),
    waitUntil: opts.waitUntil as BrowseOpts["waitUntil"] as never,
    recordHarPath: opts.networkHar ? resolve(opts.networkHar) : undefined,
    extraHeaders: context?.extraHeaders,
    ...(cookieGuard ? { cookieGuard } : {}),
    pace,
    launchArgs: resolveLaunchArgs(opts, Boolean(headed), Boolean(proxy)),
    ...(channel ? { channel } : {}),
    hideAutomation: Boolean(headed),
    ...(userAgent ? { userAgent } : {}),
    proxy,
  });
  if (userAgent) emit.log(`Presenting as: ${userAgent}`, "debug");
  if (headed) {
    emit.log(
      channel && channel !== "chromium"
        ? `Headed session uses the installed ${channel} channel with automation signals hidden.`
        : "Headed session uses Playwright's bundled Chromium (no Google Chrome found); automation signals hidden.",
      "info",
    );
  }

  // Print mode: --snapshot / --html / --json all suppress file writes.
  const printMode = opts.snapshot || opts.html || opts.json;
  let controlServer: BrowserSessionServer | null = null;
  let receivedSignal: NodeJS.Signals | null = null;
  let resolveSignal: (() => void) | null = null;
  const signalPromise = new Promise<void>((resolveSignalPromise) => {
    resolveSignal = resolveSignalPromise;
  });
  const handleSignal = (signal: NodeJS.Signals) => {
    receivedSignal = signal;
    resolveSignal?.();
  };
  const handleSigint = () => handleSignal("SIGINT");
  const handleSigterm = () => handleSignal("SIGTERM");

  try {
    await browser.open();
    if (proxyGate) await verifyBrowserProxyGate(browser, proxyGate);
    const sessionStorageFile = opts.sessionStorage ? resolve(opts.sessionStorage) : null;
    if (sessionStorageFile)
      await browser.addInitScript(
        sessionStorageInitScript(readSessionStorageFile(sessionStorageFile)),
      );
    const navResult = await browser.navigate(url);

    if (opts.fill) {
      const sep = opts.fill.indexOf("=>");
      if (sep < 0) {
        throw new Error(
          `--fill expects 'selector=>value' (got: ${opts.fill}). The separator is '=>' (not '='), so CSS attribute selectors like input[name=q] don't collide.`,
        );
      }
      await browser.fill(opts.fill.slice(0, sep), opts.fill.slice(sep + 2));
    }
    if (opts.click) await browser.click(opts.click);
    if (opts.press) await browser.press(opts.press);
    if (opts.waitFor)
      await browser.waitForSelector(opts.waitFor, Number.parseInt(opts.timeout, 10));

    let batchResult: BatchResult | undefined;
    if (opts.batch) {
      batchResult = await runBatch(browser, opts.batch, Number.parseInt(opts.timeout, 10));
    }

    if (collectPlan) {
      await runCollectMode(browser, collectPlan);
      return;
    }

    // Enlarge text before --evaluate and every gate, so the caller's script,
    // layout checks, the screenshot and the snapshot all see the enlarged page. The before/after samples must bracket
    // only the scale change: nothing else may touch the DOM between them.
    let textScale: TextScaleResult | undefined;
    if (textScaleFactor !== undefined) {
      const scope = opts.checkTextScale !== undefined ? contentScope(opts.checkTextScale) : null;
      const budget = scanNodeBudget ?? 5000;
      const before =
        opts.checkTextScale !== undefined ? await browser.sampleTextSizes(scope, budget) : null;
      await browser.applyTextScale(textScaleFactor, textScaleSource);
      if (opts.checkTextScale !== undefined) {
        const after = await browser.sampleTextSizes(scope, budget);
        textScale =
          before && after
            ? compareTextSizes(before, after, {
                selector: scope,
                factor: textScaleFactor,
                source: textScaleSource,
                maxFindings: 50,
              })
            : {
                rule: "text-scale",
                selector: scope,
                found: false,
                outcome: "fail",
                factor: textScaleFactor,
                source: textScaleSource,
                textScaleMeta: null,
                rootBeforePx: 0,
                rootAfterPx: 0,
                counts: { scaled: 0, partial: 0, fixed: 0, total: 0 },
                unmatched: 0,
                findings: [],
                truncated: false,
              };
      }
    }

    let evalResult: unknown;
    if (opts.evaluate) {
      evalResult = await browser.evaluate<unknown>(opts.evaluate);
    }

    if (opts.reviewPackPlan || opts.reviewPack) await browser.waitForReviewReady();

    // Run visibility checks AFTER any --batch interactions but BEFORE the
    // screenshot. Annotation injection happens between sampling and capture
    // so the boxes show on the saved PNG; they're cleared post-screenshot
    // so the live profile state isn't polluted.
    const collectGates = async (attempt = 0) => {
      const before = opts.reviewPackReservation
        ? await buildReviewCapturePlan(browser, opts)
        : undefined;
      let visibility: VisibilityResult[] | undefined;
      if (opts.checkVisible && opts.checkVisible.length > 0) {
        visibility = await browser.checkVisibility(opts.checkVisible, {
          sampleGrid: Number.parseInt(opts.checkVisibleSampleGrid ?? "3", 10),
        });
        if (opts.checkVisibleAnnotate !== false && !opts.reviewPackPlan && !opts.reviewPack) {
          await browser.annotateVisibility(visibility);
        }
      }

      let widths: WidthResult[] | undefined;
      if (opts.checkWidth && opts.checkWidth.length > 0) {
        widths = await browser.checkWidth(opts.checkWidth);
      }
      let overflow: OverflowResult | undefined;
      if (opts.checkOverflow) {
        overflow = await browser.checkOverflow();
      }
      let runts: RuntsResult | undefined;
      if (opts.checkRunts) {
        runts = await browser.checkRunts({
          scope: typeof opts.checkRunts === "string" ? opts.checkRunts : null,
          minChars: Number.parseInt(opts.checkRuntsMinChars ?? "40", 10),
          maxFindings: runtsMaxFindings,
        });
      }
      const hasLayoutLint =
        (opts.checkAlign?.length ?? 0) > 0 ||
        (opts.checkGap?.length ?? 0) > 0 ||
        (opts.checkClip?.length ?? 0) > 0 ||
        (opts.checkOverlap?.length ?? 0) > 0 ||
        (opts.checkCrowd?.length ?? 0) > 0;
      let layoutLint: LayoutLintResult | undefined;
      if (hasLayoutLint) {
        layoutLint = await browser.checkLayoutLint({
          scanNodeBudget,
          align: (opts.checkAlign ?? []).map((selector) => ({
            selector,
            axis: alignAxis,
            tolerancePx: alignThreshold,
          })),
          gap: (opts.checkGap ?? []).map((selector) => ({
            selector,
            axis: gapAxis,
            tolerancePx: gapThreshold,
            expectedGapPx: gapExpected,
          })),
          clip: (opts.checkClip ?? []).map((selector) => ({
            selector,
            tolerancePx: clipThreshold,
          })),
          overlap: (opts.checkOverlap ?? []).map((selector) => ({
            selector,
            tolerancePx: overlapThreshold,
          })),
          crowd: (opts.checkCrowd ?? []).map((selector) => ({
            selector,
            minGapPx: crowdMin,
          })),
        });
      }
      let hit: TargetSizeResult[] | undefined;
      if (opts.checkHit && opts.checkHit.length > 0) {
        hit = await browser.checkTargetSize(opts.checkHit, hitProfile);
      }
      const hasContentChecks =
        opts.checkPlaceholder !== undefined ||
        opts.checkImages !== undefined ||
        opts.checkTruncation !== undefined ||
        opts.checkContrast !== undefined;
      let content: ContentChecksResult | undefined;
      if (hasContentChecks) {
        content = await browser.checkContent({
          scanNodeBudget,
          placeholder:
            opts.checkPlaceholder !== undefined
              ? { scope: contentScope(opts.checkPlaceholder) }
              : null,
          image:
            opts.checkImages !== undefined
              ? {
                  scope: contentScope(opts.checkImages),
                  tolerance: parseNonNegativeNumber(
                    opts.checkImagesTolerance ?? "0.1",
                    "--check-images-tolerance",
                  ),
                }
              : null,
          truncation:
            opts.checkTruncation !== undefined
              ? {
                  scope: contentScope(opts.checkTruncation),
                  tolerance: parseNonNegativeNumber(
                    opts.checkTruncationTolerance ?? "2",
                    "--check-truncation-tolerance",
                  ),
                }
              : null,
          contrast:
            opts.checkContrast !== undefined ? { scope: contentScope(opts.checkContrast) } : null,
        });
      }
      // Diff-aware QA planning. Signature capture must also happen BEFORE any
      // annotation overlays are injected — an annotation box is a DOM change.
      let qaPlan: QaPlanReport | undefined;
      let qaCapture: QaCaptureState | undefined;
      if (opts.qaPlan || opts.qaSnapshot) {
        const qa = await runQaPlanning(browser, url, navResult.url, opts);
        qaPlan = qa.report;
        qaCapture = qa.capture;
        if (qaPlan?.manifest) {
          const m = qaPlan.manifest;
          emit.log(
            `qa-plan: class=${m.change_class} scopes=${m.scopes.map((s) => s.selector).join(",") || "-"} ` +
              `contexts=${m.contexts.length} model-calls<=${m.predicted.model_calls_ceiling} baseline=${m.baseline_source}`,
            "info",
          );
        }
      }
      let asserts: AssertResult[] | undefined;
      if (opts.assert && opts.assert.length > 0) {
        const specs = opts.assert.map(parseAssertSpec);
        asserts = await browser.checkAsserts(specs);
      }
      if (opts.reviewPackPlan || opts.reviewPackReservation) {
        const gateEnvelope: Record<string, unknown> = { runts, overflow, hit, ...layoutLint };
        if (content) assignContent(gateEnvelope, content);
        opts.capturePlanResult = await buildReviewCapturePlan(browser, opts);
        const hits = gateHitsFromEnvelope(gateEnvelope, Number.POSITIVE_INFINITY);
        for (const candidate of opts.capturePlanResult.candidates) {
          const r = candidate.rect;
          candidate.gate_hits = hits.flatMap((hit, index) => {
            const dpr = opts.capturePlanResult!.dpr;
            const h = {
              x: hit.rect.x * dpr,
              y: hit.rect.y * dpr,
              width: Math.max(1, hit.rect.width * dpr),
              height: Math.max(1, hit.rect.height * dpr),
            };
            return r.x < h.x + h.width &&
              r.x + r.width > h.x &&
              r.y < h.y + h.height &&
              r.y + r.height > h.y
              ? [{ check_id: `${hit.rule}:${index + 1}`, severity: "high" as const }]
              : [];
          });
        }
      }

      if (opts.reviewPackReservation) {
        const prefix = opts.out ?? resolve(opts.reviewPack!, opts.reviewPackContext ?? "capture");
        mkdirSync(dirname(prefix), { recursive: true, mode: 0o700 });
        writeFileSync(
          `${prefix}.attempt-${attempt}.gates.json`,
          JSON.stringify(
            {
              attempt,
              source_before: before?.source_digest,
              source_after: opts.capturePlanResult?.source_digest,
              source_evidence: opts.captureSourceEvidence,
              visibility,
              widths,
              overflow,
              runts,
              layoutLint,
              hit,
              content,
              asserts,
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
      }
      if (before) assertGatePlanStable(before, opts.capturePlanResult!);
      return {
        visibility,
        widths,
        overflow,
        runts,
        layoutLint,
        hit,
        content,
        qaPlan,
        qaCapture,
        asserts,
      };
    };
    let {
      visibility,
      widths,
      overflow,
      runts,
      layoutLint,
      hit,
      content,
      qaPlan,
      qaCapture,
      asserts,
    }: Partial<Awaited<ReturnType<typeof collectGates>>> = opts.reviewPackReservation
      ? {}
      : await collectGates();
    let a11y: A11yResult[] | undefined;
    if (opts.checkA11y && opts.checkA11y.length > 0) {
      a11y = await browser.checkA11y(opts.checkA11y, {
        tags: [...A11Y_DEFAULT_TAGS, ...(opts.checkA11yBestPractice ? ["best-practice"] : [])],
        disableRules: a11yDisabled,
        failImpact: a11yImpact,
        maxNodesPerRule: 10,
      });
    }
    const accessibility: AccessibilityResults = { a11y, textScale };
    // Vision critique. Capture tiles BEFORE any annotation overlays are injected
    // so the model sees the real page, not our boxes.
    let critique: CritiqueResult | undefined;
    let qaReuse: CritiqueReusePlan | undefined;
    let critiqueTiles: CritiqueTile[] | undefined;
    let critiqueFullPage: Buffer | undefined;
    if (opts.checkCritique !== undefined) {
      const critiqueProvider =
        context?.critiqueProvider ?? (await context?.critiqueProviderLoader?.());
      const rubric = opts.checkCritiqueRubric ?? DEFAULT_CRITIQUE_RUBRIC;
      const captured = await captureCritiqueTiles(browser, opts, critiqueProvider?.tileBudgetPx);
      critiqueTiles = captured.tiles;
      critiqueFullPage = captured.fullPage;
      let tilesToReview = captured.tiles;
      if (opts.qaReuse) {
        const reuseContext: QaContext = {
          viewport: opts.viewport ?? "desktop",
          theme: opts.qaTheme === "dark" ? "dark" : "light",
          state: opts.qaState ?? "default",
        };
        const stored = loadQaSnapshot(opts.qaTarget ?? url, reuseContext, {});
        if (stored?.screenshotPath && stored.critique) {
          qaReuse = planCritiqueReuse({
            baselineScreenshot: readFileSync(stored.screenshotPath),
            baselineCritique: stored.critique,
            currentScreenshot: captured.fullPage,
            tiles: captured.tiles,
            rubric,
            mismatchThreshold: opts.qaReuseThreshold
              ? Number.parseFloat(opts.qaReuseThreshold)
              : undefined,
          });
        } else {
          qaReuse = {
            mode: "band-diff",
            review: captured.tiles,
            decisions: [],
            tiles_total: captured.tiles.length,
            tiles_reused: 0,
            tiles_reviewed: captured.tiles.length,
            provider_calls_avoided: 0,
            mismatch_threshold: DEFAULT_REUSE_MISMATCH_RATIO,
            invalidation:
              "no persisted baseline snapshot with critique results for this target/context",
          };
        }
        tilesToReview = qaReuse.review;
        emit.log(
          `qa-reuse: ${qaReuse.tiles_reused}/${qaReuse.tiles_total} tiles reused (band-diff), ` +
            `${qaReuse.tiles_reviewed} reviewed fresh${qaReuse.invalidation ? ` — ${qaReuse.invalidation}` : ""}`,
          "info",
        );
      }
      critique = {
        ...(await runCritique({
          url: navResult.url,
          rubric,
          tiles: tilesToReview,
          provider: critiqueProvider,
        })),
        // Coverage rides on every envelope, skipped or not, so a reader can
        // tell a pass over the whole page from a pass over its first N bands.
        coverage: captured.coverage,
      };
    }
    // Page review pack capture: tiles, DOM, and signature to disk, no vision
    // call. Also before annotations, for the same reason as the critique.
    let reviewPack: ReviewPackReport | undefined;
    if (opts.reviewPack !== undefined && opts.reviewPackExpand !== undefined) {
      reviewPack = await expandReviewPackTile(browser, opts, deviceScaleFactor ?? 1);
    } else if (opts.reviewPackReservation) {
      const reservation = JSON.parse(readFileSync(resolve(opts.reviewPackReservation), "utf8"));
      opts.captureTransaction = { attempts: [] };
      const persistTransaction = () => {
        const prefix = opts.out ?? resolve(opts.reviewPack!, opts.reviewPackContext ?? "capture");
        mkdirSync(dirname(prefix), { recursive: true, mode: 0o700 });
        writeFileSync(
          `${prefix}.capture-transaction.json`,
          JSON.stringify(opts.captureTransaction, null, 2),
          { mode: 0o600 },
        );
      };
      reviewPack = await runCaptureTransaction(
        async (attempt) => {
          await browser.waitForReviewReady();
          ({
            visibility,
            widths,
            overflow,
            runts,
            layoutLint,
            hit,
            content,
            qaPlan,
            qaCapture,
            asserts,
          } = await collectGates(attempt));
          opts.captureTransactionAllocation = allocateCaptureReservation(
            reservation,
            opts.capturePlanResult!,
          );
          opts.captureTransaction!.attempts.push({
            attempt,
            status: "gated",
            source_digest: opts.capturePlanResult!.source_digest,
          });
          persistTransaction();
        },
        async () => {
          const captured = await captureReviewPackContext(browser, url, navResult, opts, qaCapture);
          opts.captureTransaction!.source_digest =
            opts.captureTransactionAllocation!.plan.source_digest;
          opts.captureTransaction!.attempts.at(-1)!.status = "captured";
          persistTransaction();
          return captured;
        },
        (attempt, error) => {
          opts.captureTransaction!.attempts.push({
            attempt,
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
            source_digest: opts.capturePlanResult?.source_digest,
          });
          persistTransaction();
        },
      );
    } else if (opts.reviewPack !== undefined) {
      reviewPack = await captureReviewPackContext(browser, url, navResult, opts, qaCapture);
    }
    // Persist the QA baseline AFTER critique so a passing run's verdicts ride
    // along with the snapshot (still before annotations mutate the page).
    if (opts.qaSnapshot && qaCapture) {
      const screenshotPng = critiqueFullPage ?? (await browser.fullPageScreenshotBuffer());
      // Persist critique results only when the full tile set was freshly
      // reviewed — a partially-reused run must never become the next
      // baseline's finding record.
      const fullCoverage =
        critique?.provider &&
        critique.outcome !== "skipped" &&
        critiqueTiles !== undefined &&
        !critique.coverage?.capped &&
        (!qaReuse || qaReuse.tiles_reused === 0);
      const persistedCritique: PersistedCritique | undefined =
        fullCoverage && critique && critiqueTiles
          ? {
              contract_version: QA_CRITIQUE_CONTRACT_VERSION,
              rubric_digest: rubricDigest(opts.checkCritiqueRubric ?? DEFAULT_CRITIQUE_RUBRIC),
              outcome: critique.outcome as "pass" | "fail",
              findings: critique.findings,
              tiles: critiqueTiles.map((t) => ({
                index: t.index,
                label: t.label,
                x: t.x ?? 0,
                scrollY: t.scrollY,
                width: t.width,
                height: t.height,
              })),
            }
          : undefined;
      const saved = saveQaSnapshot(
        qaCapture.target,
        qaCapture.context,
        {
          signature: qaCapture.signature,
          domHtml: qaCapture.domHtml,
          screenshotPng,
          ...(persistedCritique ? { critique: persistedCritique } : {}),
        },
        {},
      );
      if (qaPlan) {
        qaPlan.snapshotSaved = {
          path: saved.path,
          target: qaCapture.target,
          context: qaCapture.context,
        };
      }
      emit.log(
        `qa-snapshot: saved baseline for ${qaCapture.target} ` +
          `[${qaCapture.context.viewport}/${qaCapture.context.theme}/${qaCapture.context.state}]` +
          `${persistedCritique ? " (with critique results)" : ""}`,
        "info",
      );
    }

    const widthThreshold = Number.parseFloat(opts.checkWidthThreshold ?? "0.9");
    const annotateWidth = widths && opts.checkWidthAnnotate !== false;
    const annotateOverflow = overflow && opts.checkOverflowAnnotate !== false;
    if (annotateWidth || annotateOverflow) {
      await browser.annotateLayout({
        widths: annotateWidth ? widths! : [],
        overflow: annotateOverflow ? overflow! : null,
        widthThreshold,
      });
    }
    const annotateRunts = runts && runts.runts.length > 0 && opts.checkRuntsAnnotate !== false;
    if (annotateRunts) {
      await browser.annotateRunts(runts!);
    }
    const annotateLayoutLint = layoutLint
      ? {
          align: opts.checkAlignAnnotate === false ? [] : layoutLint.align,
          gap: opts.checkGapAnnotate === false ? [] : layoutLint.gap,
          clip: opts.checkClipAnnotate === false ? [] : layoutLint.clip,
          overlap: opts.checkOverlapAnnotate === false ? [] : layoutLint.overlap,
          crowd: opts.checkCrowdAnnotate === false ? [] : layoutLint.crowd,
        }
      : undefined;
    if (
      annotateLayoutLint &&
      (annotateLayoutLint.align.length > 0 ||
        annotateLayoutLint.gap.length > 0 ||
        annotateLayoutLint.clip.length > 0 ||
        annotateLayoutLint.overlap.length > 0 ||
        annotateLayoutLint.crowd.length > 0)
    ) {
      await browser.annotateLayoutLint(annotateLayoutLint);
    }
    const annotateHit = hit && opts.checkHitAnnotate !== false;
    if (annotateHit) {
      await browser.annotateTargetSize(hit!);
    }
    const contentBoxes = [
      ...(content ? collectContentBoxes(content, opts) : []),
      ...collectAccessibilityBoxes(accessibility, opts),
    ];
    if (contentBoxes.length > 0) {
      await browser.annotateContent(contentBoxes);
    }

    if (opts.controlFile) {
      controlServer = await startBrowserSessionServer(opts.controlFile, browser);
      process.once("SIGINT", handleSigint);
      process.once("SIGTERM", handleSigterm);
      emit.log(`browser session ready: ${controlServer.descriptorPath}`, "info");
    }

    if (opts.login) {
      const lifecycleAbort = new AbortController();
      const closeWaits: Promise<void>[] = [];
      if (loginCloseFile) {
        emit.log(
          `[--login --attached] Automation-controlled Chrome is open. Drive the visible window now. Create ${loginCloseFile} to close cleanly.`,
          "info",
        );
        closeWaits.push(waitForLoginCloseFile(loginCloseFile, lifecycleAbort.signal));
      } else {
        emit.log(
          "[--login --attached] Automation-controlled Chrome is open. Drive the visible window now. Press Enter here to close + persist cookies into the profile.",
          "info",
        );
        closeWaits.push(waitForTerminalEnter(lifecycleAbort.signal));
      }
      if (controlServer) {
        closeWaits.push(controlServer.closeRequested, signalPromise);
      }
      await Promise.race(closeWaits);
      lifecycleAbort.abort();
      if (controlServer) await controlServer.stopAccepting();
    }

    if (opts.exportCookies) {
      const exportPath = resolve(opts.exportCookies);
      writeNetscapeCookieFile(exportPath, await browser.cookies());
      emit.log(`exported live profile cookies to ${exportPath} (mode 600)`, "info");
    }

    // Auto-capture Next.js dev-overlay issues unless --no-dev-overlay was passed.
    // Cheap no-op when no <nextjs-portal> shadow host is present (non-Next.js page).
    let devOverlay: DevOverlayResult | undefined;
    if (opts.devOverlay !== false) {
      devOverlay = await captureDevOverlay(browser.currentPage);
    }

    if (printMode) {
      if (opts.captureEvaluate) {
        throw new Error(
          "--capture-evaluate requires trio mode so its result can be bound to a screenshot.",
        );
      }
      if (opts.baseline || opts.diff) {
        throw new Error(
          "--baseline / --diff require trio mode (screenshot file). Remove --snapshot/--html/--json or capture the screenshot first.",
        );
      }
      await runPrintMode(
        browser,
        navResult,
        opts,
        evalResult,
        visibility,
        widths,
        overflow,
        runts,
        layoutLint,
        hit,
        content,
        critique,
        asserts,
        devOverlay,
        batchResult,
        qaPlan,
        qaReuse ? summarizeReuse(qaReuse) : undefined,
        reviewPack,
        accessibility,
      );
    } else {
      await runTrioMode(
        browser,
        navResult,
        opts,
        evalResult,
        visibility,
        widths,
        overflow,
        runts,
        layoutLint,
        hit,
        content,
        critique,
        asserts,
        devOverlay,
        batchResult,
        qaPlan,
        qaReuse ? summarizeReuse(qaReuse) : undefined,
        reviewPack,
        accessibility,
      );
    }

    if (visibility && opts.checkVisibleAnnotate !== false) {
      await browser.clearVisibilityAnnotations();
    }
    if (annotateWidth || annotateOverflow) {
      await browser.clearLayoutAnnotations();
    }
    if (annotateRunts) {
      await browser.clearRuntsAnnotations();
    }
    if (annotateLayoutLint) {
      await browser.clearLayoutLintAnnotations();
    }
    if (annotateHit) {
      await browser.clearTargetSizeAnnotations();
    }
    if (contentBoxes.length > 0) {
      await browser.clearContentAnnotations();
    }

    if (opts.checkVisibleFail && visibility) {
      const threshold = Number.parseFloat(opts.checkVisibleThreshold ?? "0.9");
      const failed = visibility.filter(
        (r) => !r.found || !r.cssVisible || r.visibleRatio < threshold,
      );
      if (failed.length > 0) {
        for (const f of failed) {
          let reason: string;
          if (!f.found) {
            reason = "element not found";
          } else if (!f.cssVisible) {
            const hb = f.hiddenBy;
            reason = hb
              ? `CSS-hidden via ${hb.reason} on ${hb.ancestorTag}${hb.ancestorId ? `#${hb.ancestorId}` : hb.ancestorClass ? `.${hb.ancestorClass.split(" ").slice(0, 2).join(".")}` : ""} (${hb.propertyValue})`
              : "CSS-hidden (display/visibility/opacity/content-visibility)";
          } else {
            reason = `visibleRatio ${(f.visibleRatio * 100).toFixed(0)}% < ${(threshold * 100).toFixed(0)}%${f.occludedBy ? ` (occluded by ${f.occludedBy.tagName}${f.occludedBy.id ? `#${f.occludedBy.id}` : f.occludedBy.className ? `.${f.occludedBy.className.split(" ").slice(0, 2).join(".")}` : ""})` : ""}`;
          }
          emit.log(`check-visible FAIL ${f.selector}: ${reason}`, "warn");
        }
        process.exitCode = 2;
      }
    }

    if (opts.checkWidthFail && widths) {
      const failed = widths.filter((w) => !w.found || w.viewportFill < widthThreshold);
      if (failed.length > 0) {
        for (const f of failed) {
          const reason = !f.found
            ? "element not found"
            : `viewportFill ${(f.viewportFill * 100).toFixed(0)}% < ${(widthThreshold * 100).toFixed(0)}% (rect=${f.rect.width}px, viewport=${f.viewportWidth}px)`;
          emit.log(`check-width FAIL ${f.selector}: ${reason}`, "warn");
        }
        process.exitCode = 2;
      }
    }

    if (opts.checkRuntsFail && runts && runts.outcome !== "pass") {
      if (!runts.found) {
        emit.log(`check-runts FAIL ${runts.scope}: scope not found`, "warn");
      } else if (runts.outcome === "unknown") {
        emit.log(
          `check-runts FAIL ${runts.scope ?? "document"}: sweep incomplete after ${runts.scannedBlocks} blocks`,
          "warn",
        );
      } else {
        for (const hit of runts.runts) {
          emit.log(
            `check-runts FAIL ${hit.block}: last line is a lone "${hit.word}" ("…${hit.snippet.slice(-40)}")`,
            "warn",
          );
        }
      }
      process.exitCode = 2;
    }

    if (opts.checkOverflowFail && overflow?.hasHorizontalOverflow) {
      const culprit = overflow.widerThanViewport[0] ?? overflow.rightOverflow[0] ?? null;
      const detail = culprit
        ? `, top culprit: ${culprit.tagName}${culprit.id ? `#${culprit.id}` : culprit.className ? `.${culprit.className.split(" ").slice(0, 2).join(".")}` : ""} (${culprit.widthOverflowPx > 0 ? `+${culprit.widthOverflowPx}px wider` : `+${culprit.rightOverflowPx}px past right`})`
        : "";
      emit.log(
        `check-overflow FAIL: documentScrollWidth ${overflow.documentScrollWidth}px > viewport ${overflow.viewport.width}px (+${overflow.overflowPx}px)${detail}`,
        "warn",
      );
      process.exitCode = 2;
    }

    applyLayoutLintFailGates(opts, layoutLint, hit);
    applyContentFailGates(opts, content);
    applyAccessibilityFailGates(opts, accessibility);
    if (opts.checkCritiqueFail && critique && critique.outcome !== "pass") {
      const detail =
        critique.outcome === "skipped"
          ? (critique.error ?? "critique was skipped")
          : `${critique.findings.filter((f) => f.severity === "high").length} high-severity finding(s)`;
      emit.log(`check-critique FAIL: ${detail}`, "warn");
      process.exitCode = 2;
    }
    if (opts.assertFail && asserts) {
      const failed = asserts.filter((a) => a.outcome === "fail");
      for (const a of failed) {
        emit.log(
          `assert FAIL: ${a.op} ${a.selector} → "${a.actual}"${a.error ? ` (${a.error})` : ""}`,
          "warn",
        );
      }
      if (failed.length > 0) process.exitCode = 2;
    }
  } catch (error) {
    // A cookie guard that stopped the session is the real failure, not the closed-page errors it caused.
    throw browser.cookieGuardFault ?? error;
  } finally {
    process.removeListener("SIGINT", handleSigint);
    process.removeListener("SIGTERM", handleSigterm);
    await controlServer?.cleanup();
    if (opts.sessionStorage) {
      try {
        const snapshot = await browser.evaluate<{
          origin: string;
          entries: Record<string, string>;
        }>(SESSION_STORAGE_SNAPSHOT_EXPRESSION);
        if (snapshot?.origin && snapshot.origin !== "null")
          writeSessionStorageOrigin(
            resolve(opts.sessionStorage),
            snapshot.origin,
            snapshot.entries,
          );
      } catch (error) {
        emit.log(
          `sessionStorage was not saved: ${error instanceof Error ? error.message : String(error)}`,
          "warn",
        );
      }
    }
    await browser.close();
    if (browser.cookieSaveFault) {
      const fault = browser.cookieSaveFault;
      emit.log(
        `cookies from this session were not saved to the shared store: ${fault instanceof Error ? fault.message : String(fault)}`,
        "warn",
      );
    }
    if (receivedSignal) process.exitCode = receivedSignal === "SIGINT" ? 130 : 143;
  }
  if (browser.cookieGuardFault) throw browser.cookieGuardFault;
}

// ---------------------------------------------------------------------------
// Scroll-and-collect mode (--collect). Extends browse rather than adding a
// sibling command so it reuses the exact session path: persistent profile,
// cookie jar, browser channel, user agent, proxy, page-load pace gate,
// --wait-for and --batch setup steps.
// ---------------------------------------------------------------------------

interface CollectPlan {
  spec: ResolvedCollectSpec;
  limits: CollectLimits;
  pacing: ScrollPacing;
  seed: number;
  format: "json" | "jsonl";
  out: string | null;
}

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw.trim()) || Number.parseInt(raw, 10) < 1) {
    throw new Error(`${flag} must be a positive integer (got "${raw}").`);
  }
  return Number.parseInt(raw, 10);
}

function buildCollectPlan(opts: BrowseOpts): CollectPlan {
  if (opts.login) throw new Error("--collect cannot run with --login.");
  if (opts.snapshot || opts.html || opts.json) {
    throw new Error("--collect prints its own JSON; drop --snapshot, --html and --json.");
  }
  const presetName = typeof opts.collect === "string" ? opts.collect : "generic";
  const spec = resolveCollectSpec(presetName, {
    item: opts.collectItem,
    key: opts.collectKey,
    keyPattern: opts.collectKeyPattern,
    fields: opts.collectField,
    expand: opts.collectExpand,
  });
  const limits: CollectLimits = {
    ...DEFAULT_COLLECT_LIMITS,
    maxItems:
      opts.collectMaxItems === undefined
        ? null
        : parsePositiveInt(opts.collectMaxItems, "--collect-max-items"),
    maxScrolls: parsePositiveInt(opts.collectMaxScrolls ?? "60", "--collect-max-scrolls"),
    maxMs: parsePositiveInt(opts.collectMaxSeconds ?? "300", "--collect-max-seconds") * 1_000,
    idleSteps: parsePositiveInt(opts.collectIdle ?? "5", "--collect-idle"),
    expandPerStep: spec.expand ? 3 : 0,
  };
  const pacing = scrollPacingFromEnv();
  const msBounds = { min: 0, max: PACING_LIMITS.maxPauseMs };
  if (opts.collectStep) {
    pacing.step = parseRange(opts.collectStep, "--collect-step", {
      min: 0.05,
      max: PACING_LIMITS.maxStepFraction,
    });
  }
  if (opts.collectPause)
    pacing.pauseMs = parseRange(opts.collectPause, "--collect-pause", msBounds);
  if (opts.collectReadPause) {
    pacing.readPauseMs = parseRange(opts.collectReadPause, "--collect-read-pause", msBounds);
  }
  if (opts.collectReadChance !== undefined) {
    pacing.readChance = parseProbability(opts.collectReadChance, "--collect-read-chance");
  }
  if (opts.collectBackChance !== undefined) {
    pacing.backChance = parseProbability(opts.collectBackChance, "--collect-back-chance");
  }
  let seed = randomSeed();
  if (opts.collectSeed !== undefined) {
    if (!/^\d+$/.test(opts.collectSeed.trim())) {
      throw new Error(`--collect-seed must be a non-negative integer (got "${opts.collectSeed}").`);
    }
    seed = Number(BigInt(opts.collectSeed.trim()) % 4294967296n);
  }
  const format = opts.collectFormat ?? "json";
  if (format !== "json" && format !== "jsonl") {
    throw new Error(`--collect-format must be json or jsonl (got "${format}").`);
  }
  return {
    spec,
    limits,
    pacing,
    seed,
    format,
    out: opts.collectOut ? resolve(opts.collectOut) : null,
  };
}

async function runCollectMode(browser: Browser, plan: CollectPlan): Promise<void> {
  const page = browser.currentPage;
  const rng = createRng(plan.seed);
  let interrupted = false;
  const onSignal = () => {
    interrupted = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let result: Awaited<ReturnType<typeof runCollect>>;
  try {
    emit.log(
      `collect: preset ${plan.spec.preset}, item ${plan.spec.item}, seed ${plan.seed}`,
      "info",
    );
    const driver = createPageDriver(page, plan.spec, {
      rng,
      log: (message) => emit.log(message, "warn"),
    });
    result = await runCollect(driver, {
      limits: plan.limits,
      pacing: plan.pacing,
      rng,
      shouldStop: () => interrupted,
      onStep: ({ step, items, added }) =>
        emit.log(`collect: step ${step}, ${items} items (+${added})`, "debug"),
    });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  const { items, stats } = result;
  emit.log(
    `collect: ${items.length} items in ${stats.steps} steps, stopped on ${stats.stopReason}` +
      (stats.stopDetail ? ` (${stats.stopDetail})` : ""),
    "info",
  );
  const envelope = {
    url: page.url(),
    preset: plan.spec.preset,
    itemSelector: plan.spec.item,
    seed: plan.seed,
    stopReason: stats.stopReason,
    stats,
    items,
  };
  if (plan.format === "jsonl") {
    const body = items.map((item) => JSON.stringify(item)).join("\n");
    if (plan.out) {
      mkdirSync(dirname(plan.out), { recursive: true });
      writeFileSync(plan.out, body ? `${body}\n` : "");
      emit.file(plan.out, { items: items.length, stopReason: stats.stopReason, stats });
    } else if (body) {
      process.stdout.write(`${body}\n`);
    }
  } else if (plan.out) {
    mkdirSync(dirname(plan.out), { recursive: true });
    writeFileSync(plan.out, `${JSON.stringify(envelope, null, 2)}\n`);
    emit.file(plan.out, { items: items.length, stopReason: stats.stopReason, stats });
  } else {
    emit.data(envelope);
  }
  if (interrupted) process.exitCode = 130;
}

// ---------------------------------------------------------------------------
// Batch mode runner. Each step is `<verb> <args>`; see splitBatchSteps for
// the separator rule (eval steps keep semicolons inside JS quotes and
// brackets; `\;` is always a literal semicolon).
// ---------------------------------------------------------------------------

interface BatchResult {
  /** Each `clipboard [<label>]` step's read, in order. Empty if no clipboard steps ran. */
  clipboardReads: Array<{ label: string; value: string }>;
}

async function runBatch(
  browser: Browser,
  batch: string,
  defaultTimeoutMs: number,
): Promise<BatchResult> {
  const result: BatchResult = { clipboardReads: [] };
  const steps = splitBatchSteps(batch);
  for (const step of steps) {
    const trimmed = step.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.indexOf(" ");
    const verb = (spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx + 1).trim();

    switch (verb) {
      case "click":
        if (!rest) throw new Error(`batch: 'click' needs a selector (got: '${trimmed}')`);
        await browser.click(rest);
        break;
      case "fill": {
        const sep = rest.indexOf("=>");
        if (sep < 0) {
          throw new Error(`batch: 'fill' expects '<selector>=><value>' (got: '${trimmed}')`);
        }
        await browser.fill(rest.slice(0, sep), rest.slice(sep + 2));
        break;
      }
      case "press":
        if (!rest) throw new Error(`batch: 'press' needs a key (got: '${trimmed}')`);
        await browser.press(rest);
        break;
      case "wait": {
        if (!rest) throw new Error(`batch: 'wait' needs a selector or ms (got: '${trimmed}')`);
        const asNum = Number(rest);
        if (Number.isFinite(asNum)) {
          await new Promise((res) => setTimeout(res, asNum));
        } else {
          await browser.waitForSelector(rest, defaultTimeoutMs);
        }
        break;
      }
      case "eval":
        if (!rest) throw new Error(`batch: 'eval' needs a JS expression (got: '${trimmed}')`);
        await browser.evaluate(rest);
        break;
      case "reload":
        // Reload preserves cookies + sessionStorage on the same origin: the
        // only programmatic path that reproduces "drawer auto-restored from
        // sessionStorage" focus + tooltip behavior. Pair with a `wait` step
        // after to let hydration + Dialog auto-focus settle.
        await browser.reload();
        break;
      case "clipboard": {
        // Read the system clipboard and record the result so regression
        // tests can assert against it. `rest` is an optional label for the
        // stored value; defaults to "clipboard" so a bare `clipboard` verb
        // works in one-shot use. Reads land in the JSON envelope under
        // `batchClipboardReads` (see runTrioMode + runPrintMode).
        const label = rest || "clipboard";
        const value = await browser.readClipboard();
        result.clipboardReads.push({ label, value });
        break;
      }
      default:
        throw new Error(
          `batch: unknown verb '${verb}'. Supported: click, fill, press, wait, eval, reload, clipboard.`,
        );
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Print mode (--snapshot / --html / --json): stdout, no file writes
// ---------------------------------------------------------------------------

async function runPrintMode(
  browser: Browser,
  navResult: { url: string; title: string; status: number | null },
  opts: BrowseOpts,
  evalResult: unknown,
  visibility: VisibilityResult[] | undefined,
  widths: WidthResult[] | undefined,
  overflow: OverflowResult | undefined,
  runts: RuntsResult | undefined,
  layoutLint: LayoutLintResult | undefined,
  hit: TargetSizeResult[] | undefined,
  content: ContentChecksResult | undefined,
  critique: CritiqueResult | undefined,
  asserts: AssertResult[] | undefined,
  devOverlay: DevOverlayResult | undefined,
  batchResult: BatchResult | undefined,
  qaPlan: QaPlanReport | undefined,
  qaReuse: Record<string, unknown> | undefined,
  reviewPack: ReviewPackReport | undefined,
  accessibility: AccessibilityResults = {},
): Promise<void> {
  let body: string | null = null;
  if (opts.html) {
    body = await browser.htmlContent(opts.selector);
  } else if (opts.snapshot) {
    body = await browser.textSnapshot(opts.selector);
  }

  if (opts.json) {
    const result: Record<string, unknown> = {
      url: navResult.url,
      title: navResult.title,
      status: navResult.status,
      ...summarizeDiagnostics(browser.diagnostics()),
    };
    if (body !== null) result.body = body;
    if (opts.evaluate) result.eval = evalResult;
    if (opts.networkHar) result.har = resolve(opts.networkHar);
    if (visibility) result.visibility = visibility;
    if (widths) result.width = widths;
    if (overflow) result.overflow = overflow;
    if (runts) result.runts = runts;
    if (layoutLint) {
      result.align = layoutLint.align;
      result.gap = layoutLint.gap;
      result.clip = layoutLint.clip;
      result.overlap = layoutLint.overlap;
      result.crowd = layoutLint.crowd;
    }
    if (hit) result.hit = hit;
    if (accessibility.a11y) result.a11y = accessibility.a11y;
    if (accessibility.textScale) result.textScale = accessibility.textScale;
    if (content) assignContent(result, content);
    if (critique) result.critique = critique;
    if (asserts) result.asserts = asserts;
    if (devOverlay) result.devOverlay = devOverlay;
    if (qaPlan) result.qaPlan = qaPlan;
    if (qaReuse) result.qaReuse = qaReuse;
    if (reviewPack) result.reviewPack = reviewPack;
    if (opts.capturePlanResult) result.review_pack_capture_plan = opts.capturePlanResult;
    if (opts.captureSourceEvidence) result.review_pack_source_evidence = opts.captureSourceEvidence;
    if (opts.captureTransaction) result.review_pack_transaction = opts.captureTransaction;
    if (batchResult && batchResult.clipboardReads.length > 0) {
      result.batchClipboardReads = batchResult.clipboardReads;
    }
    emit.data(result);
  } else if (body !== null) {
    emit.text(body);
  } else if (opts.evaluate) {
    // --evaluate alone (no other print flag): emit the result
    if (typeof evalResult === "string") {
      emit.text(evalResult);
    } else {
      emit.data(evalResult as Record<string, unknown>);
    }
  }
}

// ---------------------------------------------------------------------------
// Trio mode (default): write <prefix>.{png,html,json}
// ---------------------------------------------------------------------------

async function runTrioMode(
  browser: Browser,
  navResult: { url: string; title: string; status: number | null },
  opts: BrowseOpts,
  evalResult: unknown,
  visibility: VisibilityResult[] | undefined,
  widths: WidthResult[] | undefined,
  overflow: OverflowResult | undefined,
  runts: RuntsResult | undefined,
  layoutLint: LayoutLintResult | undefined,
  hit: TargetSizeResult[] | undefined,
  content: ContentChecksResult | undefined,
  critique: CritiqueResult | undefined,
  asserts: AssertResult[] | undefined,
  devOverlay: DevOverlayResult | undefined,
  batchResult: BatchResult | undefined,
  qaPlan: QaPlanReport | undefined,
  qaReuse: Record<string, unknown> | undefined,
  reviewPack: ReviewPackReport | undefined,
  accessibility: AccessibilityResults = {},
): Promise<void> {
  const prefix = resolveOutPrefix(opts.out);
  mkdirSync(dirname(prefix), { recursive: true });

  const written: string[] = [];

  const skipScreenshot = opts.screenshot === false;
  let pngPath: string | undefined;
  let pngBytes: number | undefined;
  let pngFingerprint: CaptureFingerprint | null = null;
  let captureEvalResult: unknown;
  let captureViewport: { width: number; height: number } | undefined;
  let captureEvidence: unknown;
  if (!skipScreenshot) {
    pngPath = `${prefix}.png`;
    if (opts.captureEvaluate) {
      const captured = await browser.screenshotWithEvaluation(pngPath, opts.captureEvaluate, {
        fullPage: opts.fullPage !== false,
      });
      pngBytes = captured.bytes;
      captureEvalResult = captured.evaluation;
      captureViewport = captured.viewport;
      captureEvidence = captured.evidence;
    } else {
      pngBytes = await browser.screenshot(pngPath, { fullPage: opts.fullPage !== false });
    }
    if (!opts.selector && opts.fullPage !== false)
      pngFingerprint = captureThumbnailFingerprint(pngPath);
    written.push(pngPath);
  } else if (opts.captureEvaluate) {
    throw new Error("--capture-evaluate requires a screenshot; remove --no-screenshot.");
  }

  // A trio `.html` is opened in a browser later — from the files origin, from
  // another machine, from disk — so it has to carry its own CSS and media. A
  // selector capture is a DOM fragment, not a document, and stays raw.
  const htmlPath = `${prefix}.html`;
  let snapshot: StandaloneHtmlResult | undefined;
  if (opts.selector) {
    writeFileSync(htmlPath, await browser.htmlContent(opts.selector));
  } else {
    try {
      snapshot = await browser.standaloneHtml();
      writeFileSync(htmlPath, snapshot.html);
    } catch {
      // Inlining is best-effort; a raw serialization beats no snapshot at all.
      writeFileSync(htmlPath, await browser.htmlContent());
    }
  }
  written.push(htmlPath);

  const thumbnailAssociation =
    snapshot && pngPath && pngFingerprint
      ? registerCaptureThumbnail({
          htmlPath,
          pngPath,
          html: snapshot.html,
          preview: pngFingerprint,
          fullDocument: !opts.selector && opts.fullPage !== false,
          stylesheetsLinked: snapshot.stylesheetsLinked,
          resourcesLinked: snapshot.resourcesLinked,
        })
      : null;

  const diag = browser.diagnostics();
  const jsonPath = `${prefix}.json`;
  const envelope: Record<string, unknown> = {
    url: navResult.url,
    title: navResult.title,
    status: navResult.status,
    files: {
      png: pngPath ?? null,
      html: htmlPath,
      json: jsonPath,
    },
    ...summarizeDiagnostics(diag),
  };
  if (pngBytes !== undefined) envelope.screenshotBytes = pngBytes;
  if (thumbnailAssociation) envelope.thumbnailAssociation = thumbnailAssociation;
  if (snapshot) {
    envelope.htmlSnapshot = {
      stylesheetsInlined: snapshot.stylesheetsInlined,
      stylesheetsLinked: snapshot.stylesheetsLinked,
      resourcesInlined: snapshot.resourcesInlined,
      resourcesLinked: snapshot.resourcesLinked,
      inlinedBytes: snapshot.inlinedBytes,
    };
  }
  if (opts.evaluate) envelope.eval = evalResult;
  if (opts.captureEvaluate) {
    envelope.captureEval = captureEvalResult;
    envelope.captureViewport = captureViewport;
    envelope.captureEvidence = captureEvidence;
  }
  if (opts.networkHar) envelope.har = resolve(opts.networkHar);
  if (visibility) envelope.visibility = visibility;
  if (widths) envelope.width = widths;
  if (overflow) envelope.overflow = overflow;
  if (runts) envelope.runts = runts;
  if (layoutLint) {
    envelope.align = layoutLint.align;
    envelope.gap = layoutLint.gap;
    envelope.clip = layoutLint.clip;
    envelope.overlap = layoutLint.overlap;
    envelope.crowd = layoutLint.crowd;
  }
  if (hit) envelope.hit = hit;
  if (accessibility.a11y) envelope.a11y = accessibility.a11y;
  if (accessibility.textScale) envelope.textScale = accessibility.textScale;
  if (content) assignContent(envelope, content);
  if (critique) envelope.critique = critique;
  if (asserts) envelope.asserts = asserts;
  if (devOverlay) envelope.devOverlay = devOverlay;
  if (qaPlan) envelope.qaPlan = qaPlan;
  if (qaReuse) envelope.qaReuse = qaReuse;
  if (reviewPack) envelope.reviewPack = reviewPack;
  if (opts.capturePlanResult) envelope.review_pack_capture_plan = opts.capturePlanResult;
  if (opts.captureSourceEvidence) envelope.review_pack_source_evidence = opts.captureSourceEvidence;
  if (opts.captureTransaction) envelope.review_pack_transaction = opts.captureTransaction;
  if (batchResult && batchResult.clipboardReads.length > 0) {
    envelope.batchClipboardReads = batchResult.clipboardReads;
  }

  // Visual-regression: save baseline and/or diff against an existing one.
  // Both depend on the PNG being captured, so guard against --no-screenshot.
  let savedBaseline: SaveBaselineResult | undefined;
  let diff: DiffResult | undefined;
  if ((opts.baseline || opts.diff) && !pngPath) {
    throw new Error("--baseline / --diff require a screenshot; --no-screenshot disables it.");
  }
  if (opts.baseline && pngPath) {
    savedBaseline = saveBaseline(pngPath, opts.baseline);
    envelope.baselineSaved = savedBaseline;
    written.push(savedBaseline.path);
  }
  if (opts.diff && pngPath) {
    diff = diffAgainstBaseline(pngPath, opts.diff);
    envelope.diff = diff;
    written.push(diff.diffPath);
  }

  writeFileSync(jsonPath, `${JSON.stringify(envelope)}\n`);
  written.push(jsonPath);

  // Echo --evaluate result to stdout so 'harn browse <url> --evaluate ...' is
  // shell-composable without forcing the user into --json print mode.
  if (opts.evaluate) {
    if (typeof evalResult === "string") {
      emit.text(evalResult);
    } else {
      emit.data(evalResult as Record<string, unknown>);
    }
  }

  emit.log(
    `${navResult.status ?? "?"}  ${navResult.title || "(no title)"}  ${navResult.url}; wrote ${written.length} file${written.length === 1 ? "" : "s"}: ${written.join(", ")}`,
    "info",
  );

  const errSummary = [
    diag.consoleErrors.length ? `${diag.consoleErrors.length} console errors` : "",
    diag.pageErrors.length ? `${diag.pageErrors.length} page errors` : "",
    diag.failedRequests.length ? `${diag.failedRequests.length} failed requests` : "",
  ]
    .filter(Boolean)
    .join(", ");
  if (errSummary) {
    emit.log(errSummary, "warn");
  }

  if (visibility && visibility.length > 0) {
    const threshold = Number.parseFloat(opts.checkVisibleThreshold ?? "0.9");
    const lines = visibility.map((r) => {
      if (!r.found) return `  [FAIL] ${r.selector}: not found`;
      if (!r.cssVisible) {
        const hb = r.hiddenBy;
        const detail = hb
          ? `CSS-hidden [${hb.reason}] via ${hb.ancestorTag}${hb.ancestorId ? `#${hb.ancestorId}` : hb.ancestorClass ? `.${hb.ancestorClass.split(" ").slice(0, 2).join(".")}` : ""}`
          : "CSS-hidden";
        return `  [HIDDEN] ${r.selector}: ${detail}`;
      }
      const pct = (r.visibleRatio * 100).toFixed(0);
      const ok = r.visibleRatio >= threshold;
      const why =
        !ok && r.occludedBy
          ? ` (occluded by ${r.occludedBy.tagName}${r.occludedBy.id ? `#${r.occludedBy.id}` : ""}${r.occludedBy.className ? `.${r.occludedBy.className.split(" ").slice(0, 2).join(".")}` : ""})`
          : "";
      return `  [${ok ? "OK" : "FAIL"}] ${r.selector}: ${pct}% visible${why}`;
    });
    emit.log(
      `check-visible (threshold ${(threshold * 100).toFixed(0)}%):\n${lines.join("\n")}`,
      "info",
    );
  }

  if (widths && widths.length > 0) {
    const threshold = Number.parseFloat(opts.checkWidthThreshold ?? "0.9");
    const lines = widths.map((w) => {
      if (!w.found) return `  [FAIL] ${w.selector}: not found`;
      const pct = (w.viewportFill * 100).toFixed(0);
      const ok = w.viewportFill >= threshold;
      return `  [${ok ? "OK" : "FAIL"}] ${w.selector}: ${pct}% viewport-fill (${w.rect.width}px of ${w.viewportWidth}px)`;
    });
    emit.log(
      `check-width (threshold ${(threshold * 100).toFixed(0)}%):\n${lines.join("\n")}`,
      "info",
    );
  }

  if (overflow) {
    const ok = !overflow.hasHorizontalOverflow;
    const culprit = overflow.widerThanViewport[0] ?? overflow.rightOverflow[0] ?? null;
    const detail = ok
      ? "no horizontal overflow"
      : `documentScrollWidth ${overflow.documentScrollWidth}px > viewport ${overflow.viewport.width}px (+${overflow.overflowPx}px)${
          culprit
            ? `; top culprit: ${culprit.tagName}${culprit.id ? `#${culprit.id}` : culprit.className ? `.${culprit.className.split(" ").slice(0, 2).join(".")}` : ""}`
            : ""
        }`;
    emit.log(`check-overflow: [${ok ? "OK" : "FAIL"}] ${detail}`, ok ? "info" : "warn");
  }

  if (runts) {
    emit.log(
      `check-runts: [${runts.outcome.toUpperCase()}] ${runts.scope ?? "document"}: ${runts.runts.length} runt${runts.runts.length === 1 ? "" : "s"} in ${runts.scannedBlocks} scanned block${runts.scannedBlocks === 1 ? "" : "s"}${runts.truncated ? " (incomplete)" : ""}`,
      runts.outcome === "pass" ? "info" : "warn",
    );
  }

  if (layoutLint) {
    logLayoutLintSummary(layoutLint);
  }
  if (hit) {
    const lines = hit.map((result) => {
      const failed = result.nodes.filter((node) => node.outcome === "fail").length;
      const unknown = result.nodes.filter((node) => node.outcome === "unknown").length;
      return `  [${result.outcome.toUpperCase()}] ${result.selector ?? "document"}: ${failed} failed, ${unknown} unknown, ${result.nodes.length} evaluated (${result.minSizePx}px)`;
    });
    emit.log(`check-hit:\n${lines.join("\n")}`, "info");
  }
  logAccessibilitySummary(accessibility);
  if (content) {
    logContentSummary(content);
  }
  if (critique) {
    logCritiqueSummary(critique);
  }
  if (asserts && asserts.length > 0) {
    const lines = asserts.map((a) => {
      const detail =
        a.error ??
        (a.op === "count" || a.op === "exists" || a.op === "absent"
          ? `${a.selector} → ${a.actual}${a.expected ? ` (want ${a.expected})` : ""}`
          : `${a.selector} → "${a.actual.slice(0, 60)}"${a.expected ? ` (want ${a.op} "${a.expected}")` : ""}`);
      return `  [${a.outcome.toUpperCase()}] ${a.op} ${detail}`;
    });
    emit.log(`asserts:\n${lines.join("\n")}`, "info");
  }

  if (savedBaseline) {
    emit.log(
      `baseline saved: ${savedBaseline.name} → ${savedBaseline.path} (${savedBaseline.bytes} bytes)`,
      "info",
    );
  }
  if (diff) {
    const pct = (diff.mismatchRatio * 100).toFixed(2);
    const detail = diff.sizeMismatch
      ? `size mismatch (baseline ${diff.baselineDims.width}×${diff.baselineDims.height}, current ${diff.currentDims.width}×${diff.currentDims.height})`
      : `${diff.mismatchedPixels.toLocaleString()} / ${diff.totalPixels.toLocaleString()} pixels differ (${pct}%)`;
    emit.log(
      `diff vs '${diff.name}': ${detail} → ${diff.diffPath}`,
      diff.matched ? "info" : "warn",
    );
    if (opts.diffFail) {
      const threshold = Number.parseFloat(opts.diffThreshold ?? "0.01");
      if (diff.sizeMismatch || diff.mismatchRatio > threshold) {
        emit.log(
          `diff FAIL: ${pct}% mismatch > ${(threshold * 100).toFixed(2)}% threshold`,
          "warn",
        );
        process.exitCode = 2;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseNonNegativeNumber(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${flag} must be a finite non-negative number (got: ${value})`);
  }
  return parsed;
}

// A repeatable flag whose selector is optional. Without a preset, Commander
// skips the parser on a bare use and overwrites the collected list with `true`,
// dropping scopes given earlier. The empty-string preset routes bare uses
// through the collector, where they add one whole-document scope.
function optionalSelectorOption(flags: string, description: string): Option {
  return new Option(flags, description)
    .preset("")
    .argParser(collectOptionalSelector)
    .default([] as Array<string | null>);
}

function collectOptionalSelector(
  value: string,
  previous: Array<string | null> = [],
): Array<string | null> {
  return [...previous, value === "" ? null : value];
}

function normalizeCheckFailOptions(opts: BrowseOpts): void {
  // Whole-document checks can be enabled by their fail flag. Selector-based
  // checks cannot invent a scope, so reject the invocation before Chromium
  // opens instead of returning a misleading zero.
  if (opts.checkOverflowFail) opts.checkOverflow = true;
  if (opts.checkRuntsFail && opts.checkRunts === undefined) opts.checkRunts = true;
  if (opts.checkPlaceholderFail && opts.checkPlaceholder === undefined) {
    opts.checkPlaceholder = true;
  }
  if (opts.checkImagesFail && opts.checkImages === undefined) opts.checkImages = true;
  if (opts.checkTruncationFail && opts.checkTruncation === undefined) {
    opts.checkTruncation = true;
  }
  if (opts.checkContrastFail && opts.checkContrast === undefined) opts.checkContrast = true;
  if (opts.checkCritiqueFail && opts.checkCritique === undefined) opts.checkCritique = true;
  if (opts.checkHitFail && (!opts.checkHit || opts.checkHit.length === 0)) {
    opts.checkHit = [null];
  }
  if (opts.checkA11yFail && (!opts.checkA11y || opts.checkA11y.length === 0)) {
    opts.checkA11y = [null];
  }
  if (opts.checkTextScaleFail && opts.checkTextScale === undefined) opts.checkTextScale = true;

  const requireTargets = (
    failEnabled: boolean | undefined,
    targets: unknown[] | undefined,
    failFlag: string,
    checkFlag: string,
  ): void => {
    if (failEnabled && (!targets || targets.length === 0)) {
      throw new Error(`${failFlag} requires ${checkFlag}.`);
    }
  };

  requireTargets(
    opts.checkVisibleFail,
    opts.checkVisible,
    "--check-visible-fail",
    "--check-visible",
  );
  requireTargets(opts.checkWidthFail, opts.checkWidth, "--check-width-fail", "--check-width");
  requireTargets(opts.checkAlignFail, opts.checkAlign, "--check-align-fail", "--check-align");
  requireTargets(opts.checkGapFail, opts.checkGap, "--check-gap-fail", "--check-gap");
  requireTargets(opts.checkClipFail, opts.checkClip, "--check-clip-fail", "--check-clip");
  requireTargets(
    opts.checkOverlapFail,
    opts.checkOverlap,
    "--check-overlap-fail",
    "--check-overlap",
  );
  requireTargets(opts.checkCrowdFail, opts.checkCrowd, "--check-crowd-fail", "--check-crowd");
  requireTargets(opts.assertFail, opts.assert, "--assert-fail", "--assert");
  if (opts.diffFail && !opts.diff) {
    throw new Error("--diff-fail requires --diff.");
  }
}

function parseLayoutAxis(value: string, flag: string): LayoutAxis {
  if (value === "auto" || value === "x" || value === "y") return value;
  throw new Error(`${flag} must be auto, x, or y (got: ${value})`);
}

function parseTargetSizeProfile(value: string): TargetSizeProfile {
  if (value === "wcag-aa" || value === "comfortable") return value;
  throw new Error(`--check-hit-profile must be wcag-aa or comfortable (got: ${value})`);
}

function logLayoutLintSummary(result: LayoutLintResult): void {
  const lines: string[] = [];
  for (const check of result.align) {
    const worst = Math.max(
      0,
      ...check.clusters.flatMap((cluster) =>
        cluster.children.map((child) => Math.abs(child.deltaPx)),
      ),
    );
    lines.push(
      `  [${check.outcome.toUpperCase()}] align ${check.selector}: worst ${worst.toFixed(1)}px (${check.axis})`,
    );
  }
  for (const check of result.gap) {
    const worst = Math.max(
      0,
      ...check.clusters.flatMap((cluster) =>
        cluster.pairs.map((pair) => Math.abs(pair.deltaPx ?? 0)),
      ),
    );
    lines.push(
      `  [${check.outcome.toUpperCase()}] gap ${check.selector}: worst ${worst.toFixed(1)}px (${check.axis})`,
    );
  }
  for (const check of result.clip) {
    const worst = Math.max(0, ...check.issues.map((issue) => issue.maxOverrunPx));
    lines.push(
      `  [${check.outcome.toUpperCase()}] clip ${check.selector}: ${check.issues.length} issues, worst ${worst.toFixed(1)}px, ${check.unsupported.length} unknown shapes`,
    );
  }
  for (const check of result.overlap) {
    const worst = Math.max(0, ...check.issues.map((issue) => issue.areaPx));
    lines.push(
      `  [${check.outcome.toUpperCase()}] overlap ${check.selector}: ${check.issues.length} collisions, worst ${worst.toFixed(0)}px²`,
    );
  }
  for (const check of result.crowd) {
    const tightest =
      check.issues.length > 0
        ? Math.min(...check.issues.map((issue) => issue.separationPx))
        : check.minGapPx;
    lines.push(
      `  [${check.outcome.toUpperCase()}] crowd ${check.selector}: ${check.issues.length} tight pair${check.issues.length === 1 ? "" : "s"} (min gap ${check.minGapPx}px, tightest ${tightest.toFixed(1)}px)`,
    );
  }
  if (lines.length > 0) emit.log(`layout-lint:\n${lines.join("\n")}`, "info");
}

function applyLayoutLintFailGates(
  opts: BrowseOpts,
  layoutLint: LayoutLintResult | undefined,
  hit: TargetSizeResult[] | undefined,
): void {
  const gate = <T extends { selector: string; found: boolean; outcome: string }>(
    enabled: boolean | undefined,
    rule: string,
    results: T[] | undefined,
  ): void => {
    if (!enabled || !results) return;
    const failed = results.filter(
      (result) => !result.found || result.outcome === "fail" || result.outcome === "unknown",
    );
    for (const result of failed) {
      const reason = !result.found
        ? "element not found"
        : result.outcome === "unknown"
          ? "result unknown"
          : "rendered relation failed";
      emit.log(`check-${rule} FAIL ${result.selector}: ${reason}`, "warn");
    }
    if (failed.length > 0) process.exitCode = 2;
  };

  gate(opts.checkAlignFail, "align", layoutLint?.align);
  gate(opts.checkGapFail, "gap", layoutLint?.gap);
  gate(opts.checkClipFail, "clip", layoutLint?.clip);
  gate(opts.checkOverlapFail, "overlap", layoutLint?.overlap);
  gate(opts.checkCrowdFail, "crowd", layoutLint?.crowd);

  if (opts.checkHitFail && hit) {
    const failed = hit.filter(
      (result) => !result.found || result.outcome === "fail" || result.outcome === "unknown",
    );
    for (const result of failed) {
      emit.log(
        `check-hit FAIL ${result.selector ?? "document"}: ${result.found ? result.outcome : "element not found"}`,
        "warn",
      );
    }
    if (failed.length > 0) process.exitCode = 2;
  }
}

// ---------------------------------------------------------------------------
// Content checks (placeholder / image / truncation / contrast)
// ---------------------------------------------------------------------------

const CONTENT_COLORS = {
  placeholder: "#dc2626",
  image: "#f97316",
  truncation: "#a855f7",
  contrast: "#0891b2",
} as const;

interface AccessibilityResults {
  a11y?: A11yResult[];
  textScale?: TextScaleResult;
}

const ACCESSIBILITY_COLORS = { a11y: "#7c3aed", textScale: "#db2777" } as const;

function collectAccessibilityBoxes(
  results: AccessibilityResults,
  opts: BrowseOpts,
): ContentAnnotationBox[] {
  const boxes: ContentAnnotationBox[] = [];
  if (results.a11y && opts.checkA11yAnnotate !== false) {
    for (const result of results.a11y) {
      for (const finding of result.violations) {
        for (const node of finding.nodes) {
          // A document-level finding (page language, title) would tint the whole page.
          if (!node.rect || node.target[0] === "html") continue;
          boxes.push({
            rect: node.rect,
            label: `a11y ${finding.id}${finding.impact ? ` (${finding.impact})` : ""}`,
            color: ACCESSIBILITY_COLORS.a11y,
          });
        }
      }
    }
  }
  if (results.textScale && opts.checkTextScaleAnnotate !== false) {
    for (const finding of results.textScale.findings) {
      if (finding.outcome !== "fixed") continue;
      boxes.push({
        rect: finding.rect,
        label: `text fixed at ${finding.afterPx}px`,
        color: ACCESSIBILITY_COLORS.textScale,
      });
    }
  }
  return boxes;
}

function logAccessibilitySummary(results: AccessibilityResults): void {
  if (results.a11y) {
    const lines = results.a11y.map((result) => {
      if (!result.found) return `  [FAIL] ${result.selector ?? "document"}: element not found`;
      const rules = result.violations
        .slice(0, 8)
        .map((v) => `${v.id}${v.impact ? `/${v.impact}` : ""}×${v.nodeCount}`)
        .join(", ");
      return (
        `  [${result.outcome.toUpperCase()}] ${result.selector ?? "document"}: ` +
        `${result.violations.length} rule${result.violations.length === 1 ? "" : "s"} violated, ` +
        `${result.incomplete.length} need review, ${result.passedRules} passed` +
        (rules ? ` (${rules}${result.violations.length > 8 ? ", …" : ""})` : "")
      );
    });
    const failing = results.a11y.some((result) => result.outcome === "fail");
    emit.log(`check-a11y:\n${lines.join("\n")}`, failing ? "warn" : "info");
  }
  const t = results.textScale;
  if (t) {
    const detail = !t.found
      ? "element not found"
      : `${t.counts.fixed} fixed, ${t.counts.partial} partial, ${t.counts.scaled} scaled of ` +
        `${t.counts.total} text elements` +
        (t.unmatched > 0 ? ` (${t.unmatched} changed while measuring)` : "") +
        `; root ${t.rootBeforePx}px → ${t.rootAfterPx}px; ` +
        `text-scale meta ${t.textScaleMeta === null ? "absent" : `"${t.textScaleMeta}"`}` +
        (t.truncated ? " (incomplete)" : "");
    emit.log(
      `check-text-scale: [${t.outcome.toUpperCase()}] ${t.selector ?? "document"} at ${t.factor}× (${t.source}): ${detail}`,
      t.outcome === "pass" ? "info" : "warn",
    );
  }
}

function applyAccessibilityFailGates(opts: BrowseOpts, results: AccessibilityResults): void {
  if (opts.checkA11yFail && results.a11y) {
    for (const result of results.a11y) {
      if (result.outcome !== "fail") continue;
      const detail = !result.found
        ? "element not found"
        : result.violations
            .filter(
              (v) =>
                v.impact === null ||
                A11Y_IMPACT_ORDER.indexOf(v.impact) >= A11Y_IMPACT_ORDER.indexOf(result.failImpact),
            )
            .map((v) => `${v.id} (${v.impact ?? "unknown impact"}, ${v.nodeCount}): ${v.help}`)
            .join("; ");
      emit.log(`check-a11y FAIL ${result.selector ?? "document"}: ${detail}`, "warn");
      process.exitCode = 2;
    }
  }
  const t = results.textScale;
  if (opts.checkTextScaleFail && t && t.outcome !== "pass") {
    const worst = t.findings[0];
    const detail = !t.found
      ? "element not found"
      : t.outcome === "unknown"
        ? textScaleUnknownReason(t)
        : `${t.counts.fixed} text element${t.counts.fixed === 1 ? "" : "s"} did not grow` +
          (worst ? `, e.g. ${worst.selector} "${worst.text}" stayed ${worst.afterPx}px` : "");
    emit.log(`check-text-scale FAIL ${t.selector ?? "document"}: ${detail}`, "warn");
    process.exitCode = 2;
  }
}

function textScaleUnknownReason(t: TextScaleResult): string {
  if (t.counts.total === 0) return "no visible text in scope";
  if (t.unmatched > t.counts.total) {
    return `the page changed while it was measured (${t.unmatched} elements in only one sample)`;
  }
  if (t.truncated) {
    return "the text sample hit the scan budget; raise --check-scan-node-budget or narrow the scope";
  }
  return "no comparable text sample";
}

// Optional-selector flags resolve to a scope: a string selector, or null for
// the whole body when the flag was passed bare.
function contentScope(value: boolean | string): string | null {
  return typeof value === "string" ? value : null;
}

function assignContent(target: Record<string, unknown>, content: ContentChecksResult): void {
  if (content.placeholder) target.placeholder = content.placeholder;
  if (content.image) target.image = content.image;
  if (content.truncation) target.truncation = content.truncation;
  if (content.contrast) target.contrast = content.contrast;
}

function collectContentBoxes(
  content: ContentChecksResult,
  opts: BrowseOpts,
): ContentAnnotationBox[] {
  const boxes: ContentAnnotationBox[] = [];
  if (content.placeholder && opts.checkPlaceholderAnnotate !== false) {
    for (const hit of content.placeholder.hits) {
      boxes.push({
        rect: hit.rect,
        label: `placeholder ${hit.token}`,
        color: CONTENT_COLORS.placeholder,
      });
    }
  }
  if (content.image && opts.checkImagesAnnotate !== false) {
    for (const issue of content.image.issues) {
      boxes.push({ rect: issue.rect, label: `image ${issue.reason}`, color: CONTENT_COLORS.image });
    }
  }
  if (content.truncation && opts.checkTruncationAnnotate !== false) {
    for (const hit of content.truncation.hits) {
      boxes.push({
        rect: hit.rect,
        label: `truncated ${hit.how}`,
        color: CONTENT_COLORS.truncation,
      });
    }
  }
  if (content.contrast && opts.checkContrastAnnotate !== false) {
    for (const hit of content.contrast.hits) {
      if (hit.outcome !== "fail") continue;
      boxes.push({
        rect: hit.rect,
        label: `contrast ${hit.ratio}:1 < ${hit.required}`,
        color: CONTENT_COLORS.contrast,
      });
    }
  }
  return boxes;
}

function logContentSummary(content: ContentChecksResult): void {
  const lines: string[] = [];
  if (content.placeholder) {
    const c = content.placeholder;
    lines.push(
      `  [${c.outcome.toUpperCase()}] placeholder: ${c.hits.length} tell(s) in ${c.scanned} node(s)`,
    );
  }
  if (content.image) {
    const c = content.image;
    const missing = c.issues.filter((i) => i.reason === "missing").length;
    const stretched = c.issues.filter((i) => i.reason === "stretched").length;
    lines.push(
      `  [${c.outcome.toUpperCase()}] image: ${missing} missing, ${stretched} stretched of ${c.scanned}`,
    );
  }
  if (content.truncation) {
    const c = content.truncation;
    lines.push(
      `  [${c.outcome.toUpperCase()}] truncation: ${c.hits.length} clipped of ${c.scanned}`,
    );
  }
  if (content.contrast) {
    const c = content.contrast;
    const fails = c.hits.filter((h) => h.outcome === "fail").length;
    const unknown = c.hits.filter((h) => h.outcome === "unknown").length;
    lines.push(
      `  [${c.outcome.toUpperCase()}] contrast: ${fails} fail, ${unknown} unknown of ${c.scanned}`,
    );
  }
  if (lines.length > 0) emit.log(`content-checks:\n${lines.join("\n")}`, "info");
}

function applyContentFailGates(opts: BrowseOpts, content: ContentChecksResult | undefined): void {
  if (!content) return;
  const gate = (
    enabled: boolean | undefined,
    rule: string,
    result: { found: boolean; outcome: string } | undefined,
  ): void => {
    if (!enabled || !result) return;
    if (!result.found || result.outcome !== "pass") {
      const reason = !result.found
        ? "scope not found"
        : result.outcome === "unknown"
          ? "result unknown"
          : "issues found";
      emit.log(`check-${rule} FAIL: ${reason}`, "warn");
      process.exitCode = 2;
    }
  };
  gate(opts.checkPlaceholderFail, "placeholder", content.placeholder);
  gate(opts.checkImagesFail, "images", content.image);
  gate(opts.checkTruncationFail, "truncation", content.truncation);
  gate(opts.checkContrastFail, "contrast", content.contrast);
}

// ---------------------------------------------------------------------------
// Vision critique tiling
// ---------------------------------------------------------------------------

/** Envelope-safe reuse stats: everything except the `review` tiles, whose
 * base64 PNGs would bloat the JSON by megabytes. */
function summarizeReuse(plan: CritiqueReusePlan): Record<string, unknown> {
  const { review: _review, ...rest } = plan;
  return rest;
}

/** What `--qa-plan` / `--qa-snapshot` put in the JSON envelope. */
interface QaPlanReport {
  manifest?: QaManifest;
  classification?: QaClassification;
  snapshotSaved?: { path: string; target: string; context: QaContext };
  signature: { nodes: number; stylesheets: number; truncated: boolean };
}

/** The captured page state a later --qa-snapshot persist needs. Kept out of
 * the envelope: domHtml can be megabytes. */
interface QaCaptureState {
  target: string;
  context: QaContext;
  signature: QaSignature;
  domHtml: string;
}

/**
 * Diff-aware QA planning inside a browse run: capture the page's QA signature
 * (before any annotation overlay mutates the DOM) and classify against the
 * persisted baseline. Persistence happens later in the run — after critique —
 * so a passing run's verdicts ride along with the snapshot; this helper only
 * supplies the live-page inputs (signature, page height, explicit scope match
 * counts). Classification and manifest math live in lib/browser/qa-plan.ts.
 */
/** Capture the live page's QA signature and serialized DOM for the store key
 * `--qa-target` (default: the url argument) and the labelled context. */
async function captureQaState(
  browser: Browser,
  targetArg: string,
  renderedUrl: string,
  opts: BrowseOpts,
): Promise<QaCaptureState> {
  const context: QaContext = {
    viewport: opts.viewport ?? "desktop",
    theme: opts.qaTheme === "dark" ? "dark" : "light",
    state: opts.qaState ?? "default",
  };
  const target = opts.qaTarget ?? targetArg;
  const captured = await browser.qaSignature();
  const signature: QaSignature = {
    url: renderedUrl,
    capturedAt: new Date().toISOString(),
    nodes: captured.nodes,
    stylesheets: captured.stylesheets,
    ...(captured.truncated ? { truncated: true } : {}),
  };
  return { target, context, signature, domHtml: captured.domHtml };
}

async function runQaPlanning(
  browser: Browser,
  targetArg: string,
  renderedUrl: string,
  opts: BrowseOpts,
): Promise<{ report: QaPlanReport; capture: QaCaptureState }> {
  const capture = await captureQaState(browser, targetArg, renderedUrl, opts);
  const { target, context, signature } = capture;
  const report: QaPlanReport = {
    signature: {
      nodes: signature.nodes.length,
      stylesheets: signature.stylesheets.length,
      truncated: Boolean(signature.truncated),
    },
  };

  if (opts.qaPlan) {
    const baseline = await resolveQaBaseline({ target, context });
    const classification = classifySignatures(baseline.signature, signature);
    // Full-page tile ceiling from the real page height and the critique
    // tiling knobs, so the predicted cost matches what --check-critique
    // would actually spend.
    const pageHeight = await browser.currentPage.evaluate(() =>
      Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
    );
    const band = Number.parseInt(opts.checkCritiqueBand ?? "1400", 10);
    const overlap = Number.parseInt(opts.checkCritiqueOverlap ?? "120", 10);
    const maxTiles = critiqueTilingKnobs(opts).maxTiles;
    const estimatedFullPageTiles = Math.min(
      maxTiles,
      Math.max(1, Math.ceil(pageHeight / Math.max(1, band - overlap))),
    );
    const explicitScopes: QaScope[] = [];
    for (const selector of opts.qaScope ?? []) {
      const matches = await browser.currentPage.evaluate(
        (sel) => document.querySelectorAll(sel).length,
        selector,
      );
      explicitScopes.push({ selector, reason: "explicit input (--qa-scope)", matches });
    }
    report.classification = classification;
    report.manifest = buildQaManifest(classification, {
      baselineSource: baseline.source,
      ...(explicitScopes.length > 0 ? { explicitScopes } : {}),
      ...(opts.qaStates?.length ? { states: opts.qaStates } : {}),
      ...(opts.assert?.length ? { outcomeAssertions: opts.assert } : {}),
      estimatedFullPageTiles,
    });
  }

  return { report, capture };
}

/** Tiling knobs shared by the critique and the review-pack capture. The
 * routed provider's vision long-edge budget caps band height so tiles are
 * never silently downscaled by the model. */
function critiqueTilingKnobs(
  opts: BrowseOpts,
  tileBudgetPx?: number,
): { maxTiles: number; band: number; overlap: number } {
  // No flag value can exceed the hard per-invocation ceiling.
  const requested = Number.parseInt(opts.checkCritiqueMaxTiles ?? "24", 10);
  const maxTiles = Math.min(
    PAGE_REVIEW_MAX_TILE_BUDGET,
    Math.max(1, Number.isFinite(requested) ? requested : 24),
  );
  const bandFlag = Math.max(200, Number.parseInt(opts.checkCritiqueBand ?? "1400", 10));
  const band = tileBudgetPx ? Math.max(200, Math.min(bandFlag, tileBudgetPx)) : bandFlag;
  const overlap = Math.max(0, Number.parseInt(opts.checkCritiqueOverlap ?? "120", 10));
  return { maxTiles, band, overlap };
}

/** What `--review-pack` puts in the JSON envelope. */
interface ReviewPackReport {
  dir: string;
  context_id: string;
  tiles: number;
  scopes: Array<{ selector: string; tiles: number }>;
  coverage: CritiqueCoverage;
  files: PageReviewContextRecord["files"];
  /** Bands captured past the tile cap for --review-pack-hit-rect rectangles. */
  hit_bands?: number;
  /** Where the tiles came from and what the fidelity probe saw. */
  capture_fidelity?: PageReviewCaptureFidelity;
  /** Capture warnings worth surfacing beside coverage (fidelity fallback, failed probes). */
  warnings?: string[];
  /** Set by --review-pack-expand: the one region that was re-captured. */
  expanded?: PageReviewExpandedTileRecord;
}

/**
 * `--review-pack-expand`: re-render one existing tile of a pack context at
 * the context's device scale factor. The tile's CSS-pixel rect is captured by
 * scrolling the viewport to it and clipping (`captureRegionByScroll`), which
 * renders the region the way a reader sees it and yields tile size × DPR
 * pixels. A second full-page screenshot is not taken: it would reproduce the
 * very raster artifact the expand is meant to check. No other pack file
 * changes.
 */
async function expandReviewPackTile(
  browser: Browser,
  opts: BrowseOpts,
  dpr: number,
): Promise<ReviewPackReport> {
  const packDir = opts.reviewPack as string;
  const contextId = opts.reviewPackContext as string;
  const tileId = opts.reviewPackExpand as string;
  const originalContext = readPackContext(packDir, contextId);
  const { tile } = findPackTile([originalContext], tileId, contextId);
  const originalDpr = originalContext.dpr;
  const region = await browser.captureRegionByScroll({
    x: tile.x / originalDpr,
    y: tile.scrollY / originalDpr,
    width: tile.width / originalDpr,
    height: tile.height / originalDpr,
  });
  const { record, expanded } = writePackExpandedTile(packDir, contextId, {
    tileId,
    dpr,
    region,
  });
  emit.log(
    `review-pack: ${record.id}/${tileId} expanded at ${dpr}× → ${expanded.width}×${expanded.height} px, ${expanded.file}`,
    "info",
  );
  return {
    dir: packDir,
    context_id: record.id,
    tiles: record.tiles.length,
    scopes: record.scopes,
    coverage: record.coverage,
    files: record.files,
    expanded,
  };
}

/**
 * Capture-fidelity probe (capture-fidelity.ts). Every band is re-shot by
 * scrolling the viewport (`Browser.captureRegionByScroll`) and pixel compared
 * with the crop the tiler took from the full-page screenshot. When they all
 * agree the tiles stand and the record says `full-page`; when any disagrees,
 * every band is re-cut from its scrolled capture (same rects, same ids, only
 * the pixels change) and the record says `scrolled-bands`. A probe that
 * cannot run, or a re-capture with the wrong size, leaves a missing probe;
 * the caller refuses to save that context. Runs while the capture browser
 * is open; the judge never opens one.
 */
async function reconcileCaptureFidelity(
  browser: Browser,
  tiles: CritiqueTile[],
): Promise<{ tiles: CritiqueTile[]; fidelity: PageReviewCaptureFidelity; warnings: string[] }> {
  const threshold = CAPTURE_FIDELITY_MISMATCH_THRESHOLD;
  const warnings: string[] = [];
  const dpr = await browser.currentPage.evaluate(() => window.devicePixelRatio || 1);
  // Tile rects live in the full-page PNG's pixel space; the scroll capture
  // takes CSS px and renders at the page's DPR, so the two line up again.
  const cssRect = (tile: CritiqueTile) => ({
    x: (tile.x ?? 0) / dpr,
    y: tile.scrollY / dpr,
    width: tile.width / dpr,
    height: tile.height / dpr,
  });
  const shots = new Map<number, Buffer | undefined>();
  try {
    const captured = await browser.captureRegionsByScroll(tiles.map(cssRect));
    for (const [position, shot] of captured.entries()) {
      const tile = tiles[position];
      const size = pngDimensions(shot);
      if (Math.abs(size.width - tile.width) > 1 || Math.abs(size.height - tile.height) > 1) {
        warnings.push(
          `Native scrolled capture of ${tileId(position)} has different dimensions; probe incomplete.`,
        );
      } else shots.set(position, shot);
    }
  } catch (error) {
    warnings.push(
      `Native scrolled capture failed: ${error instanceof Error ? error.message : String(error)}; probe incomplete.`,
    );
  }
  const shoot = async (position: number) => shots.get(position);
  // Every band is probed. A two-band sample (top and middle) missed a raster
  // artifact that sat elsewhere on the page, and once every band has been
  // shot by scrolling, the fallback below costs nothing extra: the same shots
  // become the tiles.
  const probes: FidelityProbe[] = [];
  for (let position = 0; position < tiles.length; position++) {
    const tile = tiles[position] as CritiqueTile;
    const shot = await shoot(position);
    if (!shot) continue;
    const cmp = compareBand(
      PNG.sync.read(Buffer.from(tile.pngBase64, "base64")),
      PNG.sync.read(shot),
      threshold,
    );
    probes.push({
      tile_id: tileId(position),
      scrollY: tile.scrollY,
      height: tile.height,
      mismatch_ratio: cmp.mismatch_ratio,
    });
  }
  const fidelity = decideFidelity(probes, threshold);
  if (fidelity.source === "full-page") return { tiles, fidelity, warnings };
  const recut: CritiqueTile[] = [];
  for (let position = 0; position < tiles.length; position++) {
    const tile = tiles[position] as CritiqueTile;
    const shot = await shoot(position);
    recut.push(shot ? { ...tile, pngBase64: shot.toString("base64") } : tile);
  }
  warnings.unshift(
    `review-pack: the full-page screenshot disagreed with the viewport render on ` +
      `${fidelity.mismatched.join(", ")} (mismatch ratio above ${threshold}); every band was ` +
      "re-captured by scrolling the viewport",
  );
  return { tiles: recut, fidelity, warnings };
}

/**
 * Capture this render into a page review pack: one full-page screenshot,
 * budgeted native tiles, one candidate set per
 * --review-pack-scope selector, the serialized DOM, and the QA signature —
 * all written to disk, with no vision call. The judge stage reads them back
 * once the browser is gone.
 */
export const REVIEW_CAPTURE_RECIPE = "native-full-page-scroll-probe/v2";

async function buildReviewCapturePlan(
  browser: Browser,
  opts: BrowseOpts,
): Promise<PageReviewCapturePlan> {
  await browser.currentPage.evaluate(() => document.fonts.ready);
  const geometry = await browser.currentPage.evaluate(() => ({
    dpr: window.devicePixelRatio || 1,
    width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
    height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  }));
  const { dpr } = geometry;
  const signature = await browser.qaSignature();
  // Attribute insertion order is serialization noise, not a source change.
  // Parse an inert document so canonicalization cannot mutate the rendered page.
  const canonicalDom = await browser.currentPage.evaluate((html) => {
    const document = new DOMParser().parseFromString(html, "text/html");
    for (const el of Array.from(document.querySelectorAll("*"))) {
      const attrs = Array.from(el.attributes)
        .map((a) => ({ name: a.name, value: a.value, ns: a.namespaceURI }))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const a of Array.from(el.attributes)) el.removeAttributeNode(a);
      for (const a of attrs) el.setAttributeNS(a.ns, a.name, a.value);
    }
    return document.documentElement.outerHTML;
  }, signature.domHtml);
  const source = retainPageReviewSourceIdentity(
    { nodes: signature.nodes, stylesheets: signature.stylesheets, dom: canonicalDom },
    opts.out ?? (opts.reviewPack ? resolve(opts.reviewPack, "source") : undefined),
  );
  opts.captureSourceEvidence = source.evidence;
  const atoms = (await browser.visualAtoms()).map((a) => ({
    ...a,
    top: Math.round(a.top * dpr),
    bottom: Math.round(a.bottom * dpr),
  }));
  const { band, overlap } = critiqueTilingKnobs(opts);
  const scopes = [];
  for (const selector of opts.reviewPackScope ?? []) {
    const rects = (await browser.elementTiles(selector)).map((r) => ({
      ...r,
      x: Math.round(r.x * dpr),
      y: Math.round(r.y * dpr),
      width: Math.round(r.width * dpr),
      height: Math.round(r.height * dpr),
    }));
    scopes.push({ selector, rects });
  }
  const theme = opts.qaTheme === "dark" ? "dark" : "light";
  const viewport = opts.viewport ?? "desktop",
    state = opts.qaState ?? "default";
  return {
    schema: PAGE_REVIEW_CAPTURE_PLAN_SCHEMA,
    context_id: opts.reviewPackContext ?? `${viewport}--${theme}--${state}`,
    viewport,
    viewport_width: geometry.viewportWidth,
    viewport_height: geometry.viewportHeight,
    theme,
    state,
    dpr,
    page_width: Math.round(geometry.width * dpr),
    page_height: Math.round(geometry.height * dpr),
    source_digest: source.digest,
    recipe_version: REVIEW_CAPTURE_RECIPE,
    required_scopes: opts.reviewPackScope ?? [],
    candidates: reviewCandidateRects({
      width: Math.round(geometry.width * dpr),
      height: Math.round(geometry.height * dpr),
      bandHeight: band,
      overlap,
      atoms,
      scopes,
    }),
  };
}

async function captureReviewPackContext(
  browser: Browser,
  targetArg: string,
  navResult: { url: string; title: string },
  opts: BrowseOpts,
  qaCapture: QaCaptureState | undefined,
): Promise<ReviewPackReport> {
  const packDir = opts.reviewPack as string;
  const plan = await buildReviewCapturePlan(browser, opts);
  let allocation: PageReviewContextAllocation;
  if (opts.captureTransactionAllocation) {
    try {
      allocation = validatePageReviewAllocation(opts.captureTransactionAllocation, plan);
    } catch (error) {
      throw new CaptureSourceChanged(String(error));
    }
  } else if (opts.reviewPackAllocation) {
    try {
      allocation = validatePageReviewAllocation(
        JSON.parse(readFileSync(resolve(opts.reviewPackAllocation), "utf8")),
        plan,
      );
    } catch (error) {
      if (error instanceof Error && opts.captureSourceEvidence)
        error.message += ` Current source identity: ${opts.captureSourceEvidence.path} (sha256 ${plan.source_digest}).`;
      throw error;
    }
  } else {
    // Standalone capture retains its 24-tile default; it still obeys one hard total.
    const maxTiles = critiqueTilingKnobs(opts).maxTiles;
    const hits = parseReviewPackHitRects(opts.reviewPackHitRect);
    for (const c of plan.candidates) {
      c.gate_hits = hits.flatMap((h, i) =>
        c.rect.x < (h.x + h.width) * plan.dpr &&
        c.rect.x + c.rect.width > h.x * plan.dpr &&
        c.rect.y < (h.y + h.height) * plan.dpr &&
        c.rect.y + c.rect.height > h.y * plan.dpr
          ? [{ check_id: `hit:${i + 1}`, severity: "high" as const }]
          : [],
      );
    }
    allocation = allocateTileBudget([plan], maxTiles).contexts[0];
  }
  const start = performance.now();
  const buffer = await browser.fullPageScreenshotBuffer();
  const size = pngDimensions(buffer);
  if (size.width !== plan.page_width || size.height !== plan.page_height)
    throw opts.captureTransactionAllocation
      ? new CaptureSourceChanged("Page review image geometry changed after planning.")
      : new Error("Page review image geometry changed after planning; rerun the review.");
  const decoded = PNG.sync.read(buffer);
  const fullPageMs = performance.now() - start;
  const byId = new Map(plan.candidates.map((c) => [c.id, c]));
  const selected = allocation.selected_ids.map((id) => byId.get(id)!);
  const cropStart = performance.now();
  const tiles: CritiqueTile[] = selected.map((c, index) => ({
    index,
    label: c.label,
    x: c.rect.x,
    scrollY: c.rect.y,
    width: c.rect.width,
    height: c.rect.height,
    pngBase64: cropNativePng(decoded, c.rect).toString("base64"),
  }));
  const cropMs = performance.now() - cropStart;
  const probeStart = performance.now();
  const reconciled = await reconcileCaptureFidelity(browser, tiles);
  const probeMs = performance.now() - probeStart;
  // A lazy image can change the document bottom while a native probe is running.
  // Revalidate even failed probes so a changed plan gets the same bounded retry.
  if (opts.captureTransactionAllocation) {
    const after = await buildReviewCapturePlan(browser, opts);
    try {
      validatePageReviewAllocation(allocation, after);
    } catch (error) {
      throw new CaptureSourceChanged(String(error));
    }
  }
  if (reconciled.fidelity.probed.length !== tiles.length)
    throw new Error(
      "Page review native fidelity probe incomplete; no context was saved. " +
        reconciled.warnings.join("; "),
    );
  const bandTiles: CritiqueTile[] = [];
  const scopes = new Map<string, CritiqueTile[]>();
  for (const [index, c] of selected.entries()) {
    const tile = reconciled.tiles[index];
    if (!c.scope) bandTiles.push(tile);
    else {
      const group = scopes.get(c.scope) ?? [];
      group.push(tile);
      scopes.set(c.scope, group);
    }
  }

  const capture = qaCapture ?? (await captureQaState(browser, targetArg, navResult.url, opts));
  const writeContext = (destination: string) =>
    writePackContext(destination, {
      context: { ...capture.context, id: plan.context_id },
      url: navResult.url,
      title: navResult.title,
      fullPage: buffer,
      pageWidth: plan.page_width / plan.dpr,
      pageHeight: plan.page_height / plan.dpr,
      tiles: bandTiles,
      coverage: allocation.coverage,
      scopeTiles: [...scopes].map(([selector, tiles]) => ({ selector, tiles })),
      signature: capture.signature,
      domHtml: capture.domHtml,
      captureFidelity: reconciled.fidelity,
      viewportSize: { width: plan.viewport_width, height: plan.viewport_height },
      dpr: plan.dpr,
      recipeVersion: plan.recipe_version,
      allocationCoverage: allocation.coverage,
      capturePlan: allocation.plan,
      hitBands: 0,
    });
  const record = opts.captureTransactionAllocation
    ? writeCaptureTransaction(packDir, plan.context_id, writeContext)
    : writeContext(packDir);
  const warnings = [...reconciled.warnings];
  if (allocation.coverage.capped)
    warnings.push(
      `Review coverage is incomplete: ${allocation.coverage.uncovered_intervals.length} uncovered intervals and ${allocation.coverage.omitted_scopes.length} omitted scopes.`,
    );
  emit.log(
    `review-pack: ${record.id} captured ${record.tiles.length} tiles; full-page ${Math.round(fullPageMs)} ms, crop ${Math.round(cropMs)} ms, native probe ${Math.round(probeMs)} ms`,
    "info",
  );
  return {
    dir: packDir,
    context_id: record.id,
    tiles: record.tiles.length,
    scopes: record.scopes,
    coverage: record.coverage,
    files: record.files,
    capture_fidelity: reconciled.fidelity,
    ...(warnings.length ? { warnings } : {}),
  };
}

async function captureCritiqueTiles(
  browser: Browser,
  opts: BrowseOpts,
  tileBudgetPx?: number,
): Promise<{ tiles: CritiqueTile[]; fullPage: Buffer; coverage: CritiqueCoverage }> {
  const { maxTiles, band, overlap } = critiqueTilingKnobs(opts, tileBudgetPx);

  // Capture the whole page ONCE, then crop tiles from the pixels. Playwright's
  // clip is viewport-relative, so a below-fold band clip throws ("clipped area
  // outside the resulting image") — cropping the full-page image sidesteps that
  // and keeps every tile at full resolution.
  const buffer = await browser.fullPageScreenshotBuffer();
  const elementRects =
    typeof opts.checkCritique === "string"
      ? await browser.elementTiles(opts.checkCritique)
      : undefined;
  // Content-aware seams: atoms let band cuts snap into gaps and over-tall
  // selector tiles band internally. Extraction failing is never fatal — the
  // tiler falls back to fixed bands, today's behavior.
  let atoms: Awaited<ReturnType<Browser["visualAtoms"]>> | undefined;
  try {
    atoms = await browser.visualAtoms();
  } catch {
    atoms = undefined;
  }
  const { tiles, coverage } = tilesFromFullPage(buffer, {
    elementRects,
    bandHeight: band,
    overlap,
    maxTiles,
    atoms,
  });

  if (elementRects && elementRects.length > maxTiles) {
    emit.log(
      `check-critique: ${elementRects.length} elements matched, capped to ${maxTiles} tiles`,
      "warn",
    );
  } else if (!elementRects && tiles.length >= maxTiles) {
    emit.log(
      `check-critique: page banded to the ${maxTiles}-tile cap (raise --check-critique-max-tiles for full coverage)`,
      "warn",
    );
  }
  return { tiles, fullPage: buffer, coverage };
}
function logCritiqueSummary(critique: CritiqueResult): void {
  if (critique.outcome === "skipped") {
    emit.log(`check-critique: SKIPPED (${critique.error ?? "no provider"})`, "warn");
    return;
  }
  const high = critique.findings.filter((f) => f.severity === "high").length;
  const med = critique.findings.filter((f) => f.severity === "medium").length;
  const low = critique.findings.filter((f) => f.severity === "low").length;
  const lines = critique.findings
    .slice(0, 20)
    .map((f) => `  [${f.severity}] tile ${f.tile} ${f.category}: ${f.description}`);
  emit.log(
    `check-critique [${critique.outcome.toUpperCase()}] ${critique.tiles} tiles → ${high} high / ${med} med / ${low} low` +
      (lines.length ? `\n${lines.join("\n")}` : ""),
    critique.outcome === "fail" ? "warn" : "info",
  );
}

function summarizeDiagnostics(diag: Diagnostics): Record<string, unknown> {
  return {
    viewport: diag.viewport,
    consoleErrors: diag.consoleErrors,
    consoleEvents: diag.consoleEvents,
    pageErrors: diag.pageErrors,
    failedRequests: diag.failedRequests,
  };
}

/**
 * Merge Chromium launch flags from three sources, in order, de-duped:
 *   1. WSLg `--disable-gpu`, only when HARNERY_BROWSER_WSL_DISABLE_GPU=1. It
 *      was the default for headed launches, but software WebGL (SwiftShader)
 *      is a bot tell that sign-in flows screen for, and current WSLg exposes
 *      the host GPU through D3D12, so the flag is now opt-in for machines
 *      that still paint a blank headed window without it.
 *   2. HARNERY_BROWSER_ARGS env (whitespace-separated) — a machine-wide default.
 *   3. --browser-arg flags on this invocation (repeatable).
 */
const BROWSER_CHANNELS = new Set(["chrome", "chrome-beta", "msedge", "chromium"]);

/**
 * Pick the browser channel: `--browser-channel`, then `HARNERY_BROWSER_CHANNEL`.
 * Otherwise headed runs use the installed Google Chrome when one exists (sites
 * that screen for automation refuse the bundled build), and headless runs use
 * it when its version is at least the bundled Chromium's: the bundled build is
 * pinned at the Playwright release and misses later Chrome security fixes.
 */
function resolveBrowserChannel(
  opts: BrowseOpts,
  headed: boolean,
): "chrome" | "chrome-beta" | "msedge" | "chromium" | undefined {
  const requested = (opts.browserChannel ?? process.env.HARNERY_BROWSER_CHANNEL)?.trim();
  if (requested) {
    if (!BROWSER_CHANNELS.has(requested)) {
      throw new Error(
        `Unknown --browser-channel "${requested}". Use chrome, chrome-beta, msedge, or chromium.`,
      );
    }
    return requested as "chrome" | "chrome-beta" | "msedge" | "chromium";
  }
  if (headed) return installedChromeChannel();
  const installed = installedChromePath();
  if (!installed) return undefined;
  let bundled: string | undefined;
  try {
    bundled = chromeVersionFromExecutable(chromium.executablePath());
  } catch {
    bundled = undefined;
  }
  return preferredChromeChannel({
    installedVersion: chromeVersionFromExecutable(installed),
    bundledVersion: bundled,
  });
}

/**
 * Major version of the Chrome that will launch: the installed Chrome for the
 * `chrome` channel, else Playwright's bundled Chromium. Unknown when neither
 * answers `--version`; the user-agent store then keeps its last value.
 */
function launchedChromeMajor(channel: string | undefined): number | undefined {
  if (channel === "chrome") {
    const exe = installedChromePath();
    return exe ? chromeMajorFromExecutable(exe) : undefined;
  }
  try {
    return chromeMajorFromExecutable(chromium.executablePath());
  } catch {
    return undefined;
  }
}

function resolveLaunchArgs(opts: BrowseOpts, headed: boolean, proxyEnabled: boolean): string[] {
  const args: string[] = [];
  if (headed && process.env.HARNERY_BROWSER_WSL_DISABLE_GPU === "1") {
    args.push(...wslHeadedLaunchArgs());
  }
  const envArgs = process.env.HARNERY_BROWSER_ARGS?.trim();
  if (envArgs) args.push(...envArgs.split(/\s+/));
  if (opts.browserArg && opts.browserArg.length > 0) args.push(...opts.browserArg);
  if (proxyEnabled) args.push(WEBRTC_PROXY_ONLY_ARG);
  return [...new Set(args)];
}

async function verifyBrowserProxyGate(
  browser: Browser,
  gate: { checkUrl: string; expectedIp: string },
): Promise<void> {
  const result = await browser.navigate(gate.checkUrl);
  if (result.status === null || result.status < 200 || result.status >= 300) {
    throw new Error(
      `Browser proxy gate failed before target navigation (HTTP ${result.status ?? "unknown"}).`,
    );
  }
  const body = await browser.evaluate<string>("document.body?.innerText ?? ''");
  const observedIp = extractObservedIp(body);
  if (observedIp !== gate.expectedIp) {
    throw new Error(
      `Browser proxy gate returned ${observedIp ?? "no IP"}; expected ${gate.expectedIp}. Target navigation was blocked.`,
    );
  }
  emit.log(`browser proxy gate: ${observedIp} · expected IP confirmed`, "info");
}

/**
 * How a `browse` run handles sign-in. `--login` opens the installed Google
 * Chrome with nothing attached, because sites can detect an
 * automation-controlled browser and disable the account that signed in with
 * it. The attached window is reachable only through an explicit `--attached`.
 */
export function resolveLoginMode(
  opts: Pick<BrowseOpts, "login" | "attached" | "controlFile" | "loginCloseFile">,
): "none" | "plain" | "attached" {
  if (opts.attached && !opts.login) throw new Error("--attached requires --login.");
  if (opts.loginCloseFile && !opts.login) throw new Error("--login-close-file requires --login.");
  if (opts.controlFile && !(opts.login && opts.attached)) {
    throw new Error(
      "--control-file requires --login --attached. A sign-in to a third-party account uses plain " +
        "--login, which nothing can drive.",
    );
  }
  if (!opts.login) return "none";
  return opts.attached ? "attached" : "plain";
}

export interface ProfileLockDeps {
  exists: (path: string) => boolean;
  /** Open for writing and close again; throws when another process holds it. */
  openForWrite: (path: string) => void;
  /** The target of a symbolic link; throws when there is none. */
  readLink: (path: string) => string;
  pidAlive: (pid: number) => boolean;
  hostname: () => string;
}

const defaultProfileLockDeps: ProfileLockDeps = {
  exists: existsSync,
  openForWrite: (path) => closeSync(openSync(path, "r+")),
  readLink: (path) => readlinkSync(path),
  pidAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  hostname,
};

/**
 * Whether a running Chrome already has this profile open. A second Chrome
 * started on an open profile hands its window to the first and exits at once,
 * so a sign-in that waits on its own process would see the window "close"
 * immediately and copy nothing. Windows Chrome keeps `lockfile` open with
 * read sharing only, and deletes it on exit; a leftover file from a crash can
 * be opened for writing. Elsewhere Chrome writes a `SingletonLock` link to
 * `<host>-<pid>`; a link to a dead process on this host is stale.
 */
export function chromeProfileInUse(
  profileDir: string,
  platform: NodeJS.Platform = process.platform,
  deps: ProfileLockDeps = defaultProfileLockDeps,
): boolean {
  if (platform === "win32") {
    const lock = join(profileDir, "lockfile");
    if (!deps.exists(lock)) return false;
    try {
      deps.openForWrite(lock);
      return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "EBUSY" || code === "EPERM" || code === "EACCES";
    }
  }
  let target: string;
  try {
    target = deps.readLink(join(profileDir, "SingletonLock"));
  } catch {
    return false;
  }
  const match = /^(.*)-(\d+)$/.exec(target);
  if (!match) return true;
  if (match[1] !== deps.hostname()) return true;
  return deps.pidAlive(Number(match[2]));
}

function refuseOpenProfile(profileDir: string): void {
  if (!chromeProfileInUse(profileDir)) return;
  throw new Error(
    `A Chrome window is already open on the sign-in profile ${profileDir}, probably an earlier sign-in. ` +
      "Ask the person to finish signing in there and close that window, then run the sign-in again.",
  );
}

/**
 * `--login`: spawn the installed Google Chrome directly on the shared
 * persistent profile, with no DevTools protocol attached. Playwright enables
 * its runtime hooks in every frame it drives, and sign-in verification vendors
 * (X's is the reported case) detect that and fail the flow with no explanation.
 * The person signs in here; cookies land in the same profile that later
 * `browse` and `browse-session` runs open, so read-only captures inherit the
 * session without ever repeating the sign-in under automation.
 */
async function runPlainLogin(
  url: string,
  profileDir: string,
  loginCloseFile: string | null,
  userAgent: string | undefined,
  emit: { log: (message: string, level: "info" | "warn" | "error" | "debug") => void },
): Promise<void> {
  const executable = installedChromePath();
  if (!executable) {
    throw new Error(
      "--login needs an installed Google Chrome at a standard path; none was found on this machine. " +
        "Install Google Chrome; do not fall back to --attached for a third-party sign-in.",
    );
  }
  refuseOpenProfile(profileDir);
  mkdirSync(profileDir, { recursive: true });
  // windows-hide-allow: the person signs in to this Chrome window, so it must be visible
  const child = spawn(
    executable,
    [
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      ...(userAgent ? [`--user-agent=${userAgent}`] : []),
      url,
    ],
    { stdio: "ignore" },
  );
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
    child.once("error", () => resolveExit());
  });
  const lifecycleAbort = new AbortController();
  const waits: Promise<void>[] = [exited];
  if (loginCloseFile) {
    emit.log(
      `[--login] Plain Google Chrome is open with nothing attached. Sign in, then close the window or create ${loginCloseFile}.`,
      "info",
    );
    waits.push(waitForLoginCloseFile(loginCloseFile, lifecycleAbort.signal));
  } else {
    emit.log(
      "[--login] Plain Google Chrome is open with nothing attached. Sign in, then close the window or press Enter here.",
      "info",
    );
    waits.push(waitForTerminalEnter(lifecycleAbort.signal));
  }
  await Promise.race(waits);
  lifecycleAbort.abort();
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  }
  emit.log(`[--login] Chrome closed; cookies persisted in ${profileDir}.`, "info");
}

/** A cookie as Playwright's `BrowserContext.cookies()` returns it. */
type ProfileCookie = Parameters<typeof cookiesForDomain>[0][number];

export interface PlainLoginCookieDeps {
  /** Read every cookie in `profileDir`; Chrome must no longer be open on it. */
  readProfileCookies: (profileDir: string) => Promise<ProfileCookie[]>;
  sleep?: (ms: number) => Promise<void>;
}

export type PlainLoginCookieResult =
  | { status: "off" }
  | {
      status: "copied" | "none";
      domain: string;
      cookies: number;
      sessionCookies: number;
      /** Cookie names copied, sorted. Never values. */
      names: string[];
    }
  | { status: "failed"; domain: string; error: string };

/**
 * After a plain `--login` window closes outside WSL, copy the sign-in site's
 * cookies from the profile into the cookie store, so `fetch` and other
 * cookie-store readers are signed in too, not only runs that open the
 * profile. Only cookies for the URL's registrable domain are copied, the
 * same scope the WSL sign-in uses. A read can race the closing Chrome
 * releasing its profile, so a failed read is retried once. Never throws;
 * `HARNERY_BROWSER_LOGIN_SYNC=off` turns the copy off.
 */
export async function syncPlainLoginCookies(input: {
  url: string;
  profileDir: string;
  storePath: string;
  deps: PlainLoginCookieDeps;
  env?: NodeJS.ProcessEnv;
  retryDelayMs?: number;
}): Promise<PlainLoginCookieResult> {
  const env = input.env ?? process.env;
  if ((env.HARNERY_BROWSER_LOGIN_SYNC ?? "").toLowerCase() === "off") return { status: "off" };
  let domain = "";
  try {
    domain = harvestDomain(input.url);
    const sleep = input.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let raw: ProfileCookie[];
    try {
      raw = await input.deps.readProfileCookies(input.profileDir);
    } catch {
      await sleep(input.retryDelayMs ?? 2000);
      raw = await input.deps.readProfileCookies(input.profileDir);
    }
    const cookies = cookiesForDomain(raw, domain);
    const names = [...new Set(cookies.map((cookie) => cookie.name))].sort();
    const sessionCookies = cookies.filter((cookie) => cookie.expires <= 0).length;
    if (cookies.length > 0) {
      const jar = new CookieJar({ path: input.storePath, source: "harn-browse" });
      jar.save(mergeCookies(jar.load(), cookies));
    }
    return {
      status: cookies.length > 0 ? "copied" : "none",
      domain,
      cookies: cookies.length,
      sessionCookies,
      names,
    };
  } catch (err) {
    return { status: "failed", domain, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Read a closed profile's cookies with the installed Google Chrome that wrote
 * them, headless. The last session is restored so browser-session cookies a
 * stopped window left on disk are kept. Playwright's default
 * `--password-store=basic` and `--use-mock-keychain` are dropped so Chrome
 * decrypts the cookie database with the same key store the sign-in used.
 */
async function readPlainProfileCookies(profileDir: string): Promise<Cookie[]> {
  const executablePath = installedChromePath();
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    chromiumSandbox: browserSandboxEnabled(),
    args: ["--restore-last-session"],
    ignoreDefaultArgs: ["--password-store=basic", "--use-mock-keychain"],
    timeout: 30_000,
  });
  try {
    return await context.cookies();
  } finally {
    await context.close().catch(() => {});
  }
}

/** Run the post-sign-in copy and report it; a failure is a warning only. */
async function copyPlainLoginCookies(
  url: string,
  profileDir: string,
  storePath: string,
): Promise<void> {
  const result = await syncPlainLoginCookies({
    url,
    profileDir,
    storePath,
    deps: { readProfileCookies: readPlainProfileCookies },
  });
  if (result.status === "off") {
    emit.log(
      "[--login] HARNERY_BROWSER_LOGIN_SYNC=off: the sign-in stays in the profile only; the cookie store was not updated.",
      "info",
    );
    return;
  }
  if (result.status === "failed") {
    emit.log(
      `[--login] Could not copy ${result.domain || "the site's"} cookies from ${profileDir} into ${storePath}; the sign-in is kept in the profile, but \`${browseBinName} fetch\` stays signed out until a headless \`${browseBinName} browse ${url}\` run copies them. ${result.error}`,
      "warn",
    );
    return;
  }
  if (result.status === "none") {
    emit.log(
      `[--login] No ${result.domain} cookies were found in the profile; the sign-in may not have completed.`,
      "warn",
    );
  } else {
    emit.log(
      `[--login] Copied ${result.cookies} ${result.domain} cookies (${result.sessionCookies} browser-session) into ${storePath}: ${result.names.join(", ")}.`,
      "info",
    );
  }
  emit.data({
    login: {
      domain: result.domain,
      store: storePath,
      cookies: result.cookies,
      sessionCookies: result.sessionCookies,
      names: result.names,
    },
  });
}

/**
 * The WSL sign-in profile and the operations the cookie sync needs, or
 * `undefined` when this machine has none (not WSL, no Windows Chrome, or
 * `HARNERY_BROWSER_WSL_PLAIN=linux`).
 */
function windowsLoginProfile(): { profileWindows: string; deps: LoginSyncDeps } | undefined {
  if (!useWindowsPlainLogin()) return undefined;
  const chromeLinux = windowsChromePath();
  const localAppData = windowsLocalAppData();
  if (!chromeLinux || !localAppData) return undefined;
  const chromeWindows = wslPathToWindows(chromeLinux);
  const profileWindows = windowsPlainProfile(localAppData);
  const profileLinux = windowsPathToWsl(profileWindows);
  return {
    profileWindows,
    deps: {
      cookieDbMtimeMs: () => profileCookieDbMtimeMs(profileLinux),
      profileProcesses: () => windowsChromeProfileProcesses(profileWindows),
      harvest: (domain) =>
        harvestWindowsChromeCookies({
          chromeWindows,
          profileWindows,
          domain,
          pageTimeoutSeconds: 0,
        }),
    },
  };
}

/** One-line summary of a sync that read cookies. Names only, never values. */
function loginSyncSummary(result: LoginSyncResult, storePath: string): string {
  if (result.status === "synced") {
    return `Copied ${result.merged} ${result.domain} cookies (${result.sessionCookies} browser-session) from the sign-in profile into ${storePath}: ${result.names.join(", ")}.`;
  }
  return `The sign-in profile's ${result.domain} cookies (${result.cookies}) match the last copy; the cookie store was left as it is.`;
}

/**
 * Before a headless run under WSL, copy the target site's cookies from the
 * sign-in profile when the profile changed since the last copy and no
 * Chrome is open on it. Failures are warnings; the run continues.
 * `HARNERY_BROWSER_LOGIN_SYNC=off` turns it off.
 */
function autoSyncLoginCookies(url: string, storePath: string): void {
  if ((process.env.HARNERY_BROWSER_LOGIN_SYNC ?? "").toLowerCase() === "off") return;
  let profile: ReturnType<typeof windowsLoginProfile>;
  let domain: string;
  try {
    profile = windowsLoginProfile();
    domain = harvestDomain(url);
  } catch {
    return;
  }
  if (!profile) return;
  try {
    const result = syncLoginCookies({ domain, storePath, deps: profile.deps });
    if (result.status === "open") {
      emit.log(
        `[login-sync] The shared sign-in window (Windows Chrome on ${profile.profileWindows}) is open and changed since ${domain} cookies were last copied; this run uses the cookie store as it is. Its ${domain} session reaches headless runs after you close that window, or run \`${browseBinName} browse --sync-login ${url}\` once it is closed.`,
        "info",
      );
    } else if (result.status === "busy") {
      emit.log(
        "[login-sync] Another run is copying sign-in cookies; this run did not wait.",
        "debug",
      );
    } else if (result.status === "synced" || result.status === "unchanged") {
      emit.log(`[login-sync] ${loginSyncSummary(result, storePath)}`, "info");
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit.log(
      `[login-sync] Could not copy ${domain} cookies from the sign-in profile; continuing with the cookie store as it is. ${message}`,
      "warn",
    );
  }
}

/** `--sync-login`: copy the URL's site cookies from the sign-in profile now. */
function runSyncLogin(url: string, storePath: string): void {
  const profile = windowsLoginProfile();
  if (!profile) {
    throw new Error(
      "--sync-login needs WSL with the Windows Google Chrome; this machine has no Windows sign-in profile.",
    );
  }
  const domain = harvestDomain(url);
  const result = syncLoginCookies({ domain, storePath, deps: profile.deps, force: true });
  if (result.status === "no-profile") {
    throw new Error(
      `The sign-in profile ${profile.profileWindows} has no cookies yet; sign in with \`${browseBinName} browse --login ${url}\` first.`,
    );
  }
  if (result.status === "open") {
    throw new Error(
      `Chrome is open on the sign-in profile ${profile.profileWindows} (process ${result.processes.join(", ")}). Close that window, then run --sync-login again.`,
    );
  }
  if (result.status === "busy") {
    throw new Error("Another run is copying sign-in cookies right now; try again in a moment.");
  }
  if (result.cookies === 0) {
    emit.log(`[--sync-login] No ${domain} cookies were found in the sign-in profile.`, "warn");
  } else {
    emit.log(`[--sync-login] ${loginSyncSummary(result, storePath)}`, "info");
  }
  emit.data({
    loginSync: {
      domain,
      store: storePath,
      status: result.status,
      cookies: result.cookies,
      merged: result.merged,
      sessionCookies: result.sessionCookies,
      names: result.names,
    },
  });
}

/**
 * Under WSL, `--login` opens the Windows host's Google Chrome when one
 * is installed. Some sign-in flows reject every browser running inside WSL,
 * even a plain Linux Chrome, while the Windows desktop Chrome signs in
 * normally. `HARNERY_BROWSER_WSL_PLAIN=linux` keeps the Linux Chrome.
 */
function useWindowsPlainLogin(): boolean {
  if (!isWSL()) return false;
  if ((process.env.HARNERY_BROWSER_WSL_PLAIN ?? "").toLowerCase() === "linux") return false;
  return windowsChromePath() !== undefined;
}

/**
 * The WSL form of `--login`: the person signs in through the Windows
 * Chrome on a dedicated Windows profile with nothing attached. Before the
 * window opens, the profile is set to continue where it left off, so Chrome
 * keeps browser-session cookies when the window closes. When the window
 * closes, the profile's cookies for the sign-in site are read and merged
 * into the shared cookie store, which later `browse` runs attach, and the
 * last page open on that site is reported so an agent can resume from it.
 */
async function runWindowsPlainLogin(
  url: string,
  storePath: string,
  loginCloseFile: string | null,
  emit: Pick<EmitContext, "log" | "data">,
): Promise<void> {
  const chromeLinux = windowsChromePath();
  const localAppData = windowsLocalAppData();
  if (!chromeLinux || !localAppData) {
    throw new Error(
      "--login under WSL needs the Windows Google Chrome and %LOCALAPPDATA%; neither was readable.",
    );
  }
  const chromeWindows = wslPathToWindows(chromeLinux);
  const profileWindows = windowsPlainProfile(localAppData);
  if (windowsChromeProfileProcesses(profileWindows).length > 0) {
    throw new Error(
      `A Chrome window is already open on the sign-in profile ${profileWindows}, probably an earlier sign-in. ` +
        "Ask the person to finish signing in there and close that window, then run the sign-in again.",
    );
  }
  const keep = keepWindowsChromeSession({ chromeWindows, profileWindows });
  if (!keep.kept) {
    emit.log(
      "[--login] Could not set the sign-in profile to keep browser-session cookies. A sign-in that relies on them survives only if you end it from the terminal instead of closing the window.",
      "warn",
    );
  }
  // The profile continues where it left off, so without this every sign-in
  // window reopens every tab saved before it, blank pages from headless runs
  // included, and the list grows each time.
  const clear = clearWindowsChromeSessionTabs({ profileWindows });
  if (!clear.cleared) {
    emit.log(
      "[--login] Could not clear the sign-in profile's saved tabs; the window may reopen tabs from earlier sign-ins.",
      "warn",
    );
  }
  // windows-hide-allow: the person signs in to this Chrome window, so it must be visible
  const child = spawn(
    chromeLinux,
    [`--user-data-dir=${profileWindows}`, "--no-first-run", "--no-default-browser-check", url],
    { stdio: "ignore" },
  );
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
    child.once("error", () => resolveExit());
  });
  const lifecycleAbort = new AbortController();
  const waits: Promise<void>[] = [exited];
  const how = loginCloseFile ? `create ${loginCloseFile}` : "press Enter here";
  emit.log(
    `[--login] Windows Google Chrome is open with nothing attached (profile ${profileWindows}). Sign in, then close the window or ${how}.`,
    "info",
  );
  waits.push(
    loginCloseFile
      ? waitForLoginCloseFile(loginCloseFile, lifecycleAbort.signal)
      : waitForTerminalEnter(lifecycleAbort.signal),
  );
  await Promise.race(waits);
  lifecycleAbort.abort();
  const stop = stopWindowsChromeProfile(profileWindows);
  if (stop.forced > 0) {
    emit.log(
      "[--login] Chrome did not close when asked and was stopped. Cookies set in its last 30 seconds may be missing; run the sign-in again if later pages are signed out.",
      "warn",
    );
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  const domain = harvestDomain(url);
  const { cookies, pages } = harvestWindowsChromeCookies({ chromeWindows, profileWindows, domain });
  try {
    recordLoginSync({
      domain,
      storePath,
      cookies,
      cookieDbMtimeMs: profileCookieDbMtimeMs(windowsPathToWsl(profileWindows)),
    });
  } catch {
    // The record only saves the next headless run a repeat read.
  }
  const lastPage = pages[0] ?? null;
  const names = [...new Set(cookies.map((cookie) => cookie.name))].sort();
  const sessionCookies = cookies.filter((cookie) => cookie.expires <= 0).length;
  if (cookies.length === 0) {
    emit.log(
      `[--login] No ${domain} cookies were found in the Windows profile; the sign-in may not have completed.`,
      "warn",
    );
  } else {
    const jar = new CookieJar({ path: storePath, source: "harn-browse" });
    jar.save(mergeCookies(jar.load(), cookies));
    emit.log(
      `[--login] Copied ${cookies.length} ${domain} cookies (${sessionCookies} browser-session) into ${storePath}: ${names.join(", ")}.`,
      "info",
    );
  }
  if (lastPage) {
    emit.log(
      `[--login] Last page: ${lastPage} (the last page you had open on ${domain}; open it to continue where the sign-in left off, since its address may carry a sign-in token that cookies alone do not replace).`,
      "info",
    );
  }
  emit.data({
    login: {
      domain,
      store: storePath,
      cookies: cookies.length,
      sessionCookies,
      names,
      lastPage,
      pages,
    },
  });
}

async function waitForLoginCloseFile(path: string, signal?: AbortSignal): Promise<void> {
  while (!existsSync(path) && !signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (signal?.aborted) return;
  unlinkSync(path);
}

/** Both sign-in paths print this once their window is open. */
const LOGIN_WINDOW_OPEN = "is open with nothing attached";
/** How long `--detach` waits for the background sign-in to report its window. */
const DETACHED_LOGIN_READY_MS = 30_000;

/**
 * What a detached `--login` runs in the background, and where it keeps its
 * close file and log. The background process is an ordinary `--login` run
 * that waits on the close file instead of the terminal, with the store and
 * profile passed explicitly so it writes where this run would have.
 */
export function detachedLoginPlan(input: {
  url: string;
  store: string;
  profile: string;
  userAgent?: string;
  cookies: boolean;
  pace: boolean;
  closeFile: string | null;
  dir: string;
  stamp: string;
}): { args: string[]; closeFile: string; logFile: string } {
  const closeFile = input.closeFile ?? join(input.dir, `login-${input.stamp}.close`);
  const logFile = join(input.dir, `login-${input.stamp}.log`);
  const args = [
    "browse",
    input.url,
    "--login",
    "--login-close-file",
    closeFile,
    "--store",
    input.store,
    "--profile",
    input.profile,
  ];
  if (input.userAgent) args.push("--user-agent", input.userAgent);
  if (!input.cookies) args.push("--no-cookies");
  if (!input.pace) args.push("--no-pace");
  return { args, closeFile, logFile };
}

/** The sentence an agent passes on to the person while the sign-in window is open. */
export function loginRelaySentence(url: string): string {
  let site = url;
  try {
    site = harvestDomain(url);
  } catch {
    // An address with no registrable domain is shown as given.
  }
  return `A separate Chrome window is open at ${site}. Sign in there, then close that window and tell me when you're done.`;
}

/**
 * `--login --detach`: start the sign-in in a background process and return
 * once its window is open, so an agent can tell the person what to do
 * instead of waiting, silent, on a command a time limit may stop. The
 * background process copies the cookies when the window closes and writes
 * its report to the log.
 */
async function runDetachedLogin(
  url: string,
  opts: BrowseOpts,
  loginCloseFile: string | null,
): Promise<void> {
  const dir = dirname(FALLBACK_OUT_PREFIX);
  mkdirSync(dir, { recursive: true });
  const profile = resolve(opts.profile ?? DEFAULT_PROFILE);
  // Refuse here, before anything starts, so the agent hears it at once.
  if (!useWindowsPlainLogin()) refuseOpenProfile(profile);
  const plan = detachedLoginPlan({
    url,
    store: resolve(opts.store ?? DEFAULT_STORE),
    profile,
    userAgent: opts.userAgent,
    cookies: opts.cookies !== false,
    pace: opts.pace !== false,
    closeFile: loginCloseFile,
    dir,
    stamp: new Date().toISOString().replace(/[:.]/g, "-"),
  });
  const logFd = openSync(plan.logFile, "a");
  // The background process runs Harnery's own entry, so pass on the host's
  // command name for the instructions it prints.
  const child = spawn(process.execPath, [harnCliEntry(), ...plan.args], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
    env: { ...process.env, HARNERY_BIN: browseBinName },
  });
  closeSync(logFd);
  let exitCode: number | null | undefined;
  child.once("exit", (code) => {
    exitCode = code;
  });
  child.once("error", () => {
    exitCode = -1;
  });
  const readLog = () => {
    try {
      return readFileSync(plan.logFile, "utf8");
    } catch {
      return "";
    }
  };
  const deadline = Date.now() + DETACHED_LOGIN_READY_MS;
  let open = false;
  while (Date.now() < deadline) {
    const text = readLog();
    if (text.includes(LOGIN_WINDOW_OPEN)) {
      open = true;
      break;
    }
    if (exitCode !== undefined) {
      const tail = text.trim().split(/\r?\n/).slice(-5).join("\n");
      throw new Error(
        `The sign-in stopped before its window opened (exit ${exitCode ?? "signal"}).${tail ? `\n${tail}` : ""}`,
      );
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  child.unref();
  const tellPerson = loginRelaySentence(url);
  if (open) {
    emit.log(
      `[--login --detach] The sign-in window is open. Tell the person: "${tellPerson}"`,
      "info",
    );
  } else {
    emit.log(
      `[--login --detach] The sign-in did not report its window within ${DETACHED_LOGIN_READY_MS / 1000} seconds; read ${plan.logFile} before telling the person anything.`,
      "warn",
    );
  }
  emit.log(
    `[--login --detach] When they are done, read ${plan.logFile}: it ends with the cookies copied. To close the window from here, create ${plan.closeFile}.`,
    "info",
  );
  emit.data({
    login: {
      status: open ? "open" : "unconfirmed",
      detached: true,
      pid: child.pid ?? null,
      tellPerson,
      closeFile: plan.closeFile,
      log: plan.logFile,
    },
  });
}

async function waitForTerminalEnter(signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolveWait) => {
    const onData = () => {
      cleanup();
      resolveWait();
    };
    const onAbort = () => {
      cleanup();
      resolveWait();
    };
    const cleanup = () => {
      process.stdin.removeListener("data", onData);
      signal.removeEventListener("abort", onAbort);
    };
    process.stdin.once("data", onData);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Upper bound on manually supplied --review-pack-hit-rect values. */
const REVIEW_PACK_HIT_RECT_MAX = 50;

/** `x,y,w,h` integer rectangles from repeated --review-pack-hit-rect flags. */
function parseReviewPackHitRects(
  specs: string[] | undefined,
): Array<{ x: number; y: number; width: number; height: number }> {
  const list = specs ?? [];
  if (list.length > REVIEW_PACK_HIT_RECT_MAX) {
    throw new Error(
      `--review-pack-hit-rect accepts at most ${REVIEW_PACK_HIT_RECT_MAX} rectangles (got ${list.length}).`,
    );
  }
  return list.map((spec) => {
    const parts = spec.split(",").map((part) => part.trim());
    const nums = parts.map((part) => (/^-?\d+$/.test(part) ? Number.parseInt(part, 10) : NaN));
    if (parts.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
      throw new Error(
        `--review-pack-hit-rect must be four integers x,y,w,h in document px (got: ${spec}).`,
      );
    }
    const [x, y, width, height] = nums as [number, number, number, number];
    if (width < 0 || height < 0) {
      throw new Error(
        `--review-pack-hit-rect width and height must not be negative (got: ${spec}).`,
      );
    }
    return { x, y, width, height };
  });
}

function parseDeviceScaleFactor(spec: string | undefined): number | undefined {
  if (spec === undefined) return undefined;
  const value = Number.parseFloat(spec);
  if (!Number.isFinite(value) || value < 1 || value > 4) {
    throw new Error(`--device-scale-factor must be a number between 1 and 4 (got: ${spec})`);
  }
  return value;
}

function parseViewport(spec: string): { width: number; height: number } {
  const preset = VIEWPORT_PRESETS[spec.toLowerCase()];
  if (preset) return preset;
  const match = /^(\d+)x(\d+)$/.exec(spec.trim());
  if (!match) {
    throw new Error(
      `--viewport must be a preset (mobile|tablet|desktop|hd) or 'WxH' (got: ${spec})`,
    );
  }
  return { width: Number.parseInt(match[1]!, 10), height: Number.parseInt(match[2]!, 10) };
}

/**
 * Pick the trio prefix. Precedence:
 *   1. Explicit --out <prefix>.
 *   2. ~/.cache/harnery/browse/last fallback.
 */
function resolveOutPrefix(explicit: string | undefined): string {
  if (explicit) return isAbsolute(explicit) ? explicit : resolve(explicit);
  return FALLBACK_OUT_PREFIX;
}

// Suppress unused-import warning in build modes that strip dead imports.
void statSync;
