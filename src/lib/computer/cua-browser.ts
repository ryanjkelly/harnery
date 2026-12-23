/**
 * Pure helpers behind the Cua Driver's browser surface (ADR 0250): which
 * browser calls one driver call makes, what a browser call's result showed,
 * and the window-list parsing and script building `openBrowserWindow` and
 * `closeWindow` use. Nothing here runs a process; `cua.ts` wires it up.
 *
 * Internal module: not exported from package.json.
 */

import type { BrowserCall, BrowserObservation, Rect, WindowRef } from "./types.ts";

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const int = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined;

/** Browser tools that change a tab without typing or pointing. */
const ACT_TOOLS: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_select",
  "browser_dialog",
  "browser_download",
  "browser_set_input_files",
]);
const POINT_TOOLS: ReadonlySet<string> = new Set(["browser_click", "browser_pointer"]);

function entry(
  kind: BrowserCall["kind"],
  tool: string,
  session: string | undefined,
  fields: Partial<Omit<BrowserCall, "kind" | "tool" | "session">> = {},
): BrowserCall {
  const out: BrowserCall = { kind, tool };
  if (session !== undefined) out.session = session;
  for (const [key, value] of Object.entries(fields))
    if (value !== undefined) (out as unknown as Json)[key] = value;
  return out;
}

/** One `run_steps` step as `{tool, args}`; also accepts the `{"<tool>": {...args}}` form. */
function stepCall(step: unknown): { tool: string; args: Json; session?: string } | undefined {
  if (!isRecord(step)) return undefined;
  if (typeof step.tool === "string") {
    const out: { tool: string; args: Json; session?: string } = {
      tool: step.tool,
      args: isRecord(step.args) ? step.args : {},
    };
    const session = str(step.session);
    if (session !== undefined) out.session = session;
    return out;
  }
  const keys = Object.keys(step);
  const only = keys.length === 1 ? keys[0] : undefined;
  if (only !== undefined && isRecord(step[only])) return { tool: only, args: step[only] as Json };
  return undefined;
}

function classify(tool: string, args: Json, outerSession: string | undefined): BrowserCall[] {
  const session = str(args.session) ?? outerSession;
  const ids = {
    target_id: str(args.target_id),
    tab_id: str(args.tab_id),
  };
  const window = { pid: int(args.pid), window_id: int(args.window_id) };
  switch (tool) {
    case "browser_prepare":
      return [
        entry(
          isRecord(args.strategy) && args.strategy.kind === "existing_profile"
            ? "attach"
            : "launch",
          tool,
          session,
          window,
        ),
      ];
    case "get_browser_state":
      return [
        ids.target_id !== undefined
          ? entry("read", tool, session, ids)
          : entry("bind", tool, session, window),
      ];
    case "browser_type":
      return [entry("type", tool, session, { ...ids, ref: str(args.ref) })];
    case "page":
      return [entry("opaque", tool, session)];
    case "run_steps": {
      const steps = Array.isArray(args.steps) ? args.steps : [];
      return steps.flatMap((step) => {
        const call = stepCall(step);
        return call ? classify(call.tool, call.args, call.session ?? session) : [];
      });
    }
    case "run_script":
      return typeof args.script === "string" && args.script.includes("browser_")
        ? [entry("opaque", tool, session)]
        : [];
  }
  if (POINT_TOOLS.has(tool)) return [entry("point", tool, session, { ...ids, ref: str(args.ref) })];
  if (ACT_TOOLS.has(tool))
    return [
      entry("act", tool, session, {
        ...ids,
        ref: str(args.ref),
        ...(tool === "browser_navigate" ? { navigates: true } : {}),
      }),
    ];
  return [];
}

/**
 * The browser calls inside one Cua Driver call: the call itself, each step of
 * `run_steps`, or one `opaque` entry for a `run_script` program that names a
 * browser tool. Empty when the call touches no browser.
 */
export function cuaBrowserCalls(tool: string, args: Record<string, unknown>): BrowserCall[] {
  return classify(tool, args, undefined);
}

/**
 * A field label or name that asks for a secret: a password, passcode,
 * passphrase, PIN, one-time or verification code, OTP or 2FA code.
 */
export const SENSITIVE_FIELD_PATTERN =
  /pass(?:word|code|phrase)|\bpin\b|one[-_ ]?time[-_ ]?(?:pass)?code|\botp\b|\b2fa\b|two[-_ ]?factor|(?:verification|security|auth(?:entication)?) code|type=password|autocomplete=(?:one-time-code|current-password|new-password)/i;

/** A password manager by name, or a save, update or fill-password offer. */
export const PASSWORD_OFFER_PATTERN =
  /\b(?:1password|bitwarden|lastpass|dashlane|keeper|nordpass|proton ?pass)\b|\b(?:save|update|fill|use|suggest(?:ed)?)\s+(?:(?:a|the|this|your|strong|saved)\s+)*password\b/i;

const EDITABLE_ROLES = /^(?:textbox|searchbox|combobox|spinbutton|textfield|text field)$/i;
const EDITABLE_NODES = /^(?:input|textarea|select)$/i;

interface RefInfo {
  ref?: string;
  editable: boolean;
  text: string;
}

function refInfo(value: unknown): RefInfo | undefined {
  if (!isRecord(value)) return undefined;
  const actions = Array.isArray(value.actions) ? value.actions : [];
  const states = isRecord(value.states) ? value.states : {};
  const label = String(value.label ?? "");
  const nonText = /\btype=(?:checkbox|radio|button|submit|reset|hidden|image)\b/i.test(label);
  const editable =
    !nonText &&
    (actions.includes("type") ||
      (states.editable !== undefined && states.editable !== false) ||
      (typeof value.role === "string" && EDITABLE_ROLES.test(value.role)) ||
      (typeof value.node === "string" && EDITABLE_NODES.test(value.node)) ||
      /\bcontenteditable\b/i.test(label));
  const text = [value.name, value.label].filter((v) => typeof v === "string").join(" ");
  const info: RefInfo = { editable, text };
  const ref = str(value.ref);
  if (ref !== undefined) info.ref = ref;
  return info;
}

function snapshotOf(
  result: Json,
  call: BrowserCall,
): NonNullable<BrowserObservation["snapshot"]> | undefined {
  const target_id = str(result.target_id) ?? call.target_id;
  const tab_id = str(result.tab_id) ?? call.tab_id;
  if (target_id === undefined || tab_id === undefined) return undefined;
  const refs = [
    ...(Array.isArray(result.refs) ? result.refs : []),
    ...(Array.isArray(result.content_refs) ? result.content_refs : []),
  ]
    .map(refInfo)
    .filter((r): r is RefInfo => r !== undefined);
  const sensitive = new Set<string>();
  for (const r of refs)
    if (r.ref !== undefined && r.editable && SENSITIVE_FIELD_PATTERN.test(r.text))
      sensitive.add(r.ref);
  const outline = typeof result.outline === "string" ? result.outline : "";
  const password_offer =
    refs.some((r) => PASSWORD_OFFER_PATTERN.test(r.text)) || PASSWORD_OFFER_PATTERN.test(outline);
  return { target_id, tab_id, sensitive_refs: [...sensitive], password_offer };
}

/** What one browser call's stdout showed. Output that is not a JSON object shows nothing. */
export function cuaBrowserObservation(call: BrowserCall, stdout: string): BrowserObservation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const refused = isCuaRefusal(parsed);
  switch (call.kind) {
    case "bind": {
      const target_id = str(parsed.target_id);
      if (refused || target_id === undefined || (parsed.status ?? "ok") !== "ok") return {};
      const bound: NonNullable<BrowserObservation["bound"]> = { target_id };
      if (call.pid !== undefined) bound.pid = call.pid;
      if (call.window_id !== undefined) bound.window_id = call.window_id;
      return { bound };
    }
    case "launch": {
      if (refused) return {};
      const pid = int(parsed.prepared_pid) ?? int(parsed.browser_pid) ?? int(parsed.pid);
      return pid === undefined ? {} : { launched_pid: pid };
    }
    case "read": {
      if (refused) return {};
      const snapshot = snapshotOf(parsed, call);
      return snapshot ? { snapshot } : {};
    }
    case "type":
    case "point":
    case "act":
      return { delivered: !refused && (isRecord(parsed.delivery) || parsed.status === "ok") };
    default:
      return {};
  }
}

/** One record of the driver's `list_windows` result. */
export interface ListedWindow {
  pid: number;
  window_id: number;
  app_name: string;
  z_index: number | null;
  /** The window's frame, when the record carries a complete one. */
  frame?: Rect;
}

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** A record's frame: its `bounds` object, else top-level `x`/`y`/`width`/`height`. */
function frameOf(row: Json): Rect | undefined {
  const source = isRecord(row.bounds) ? row.bounds : row;
  const x = finite(source.x);
  const y = finite(source.y);
  const width = finite(source.width);
  const height = finite(source.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined)
    return undefined;
  return { x, y, width, height };
}

/**
 * The windows in a `list_windows` result (`{"windows": [...]}`, which may sit
 * beside a `_legacy_windows` copy, or a bare array), with each frame when known.
 */
export function parseWindowList(stdout: string): ListedWindow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.windows)
      ? parsed.windows
      : [];
  const out: ListedWindow[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const pid = int(row.pid);
    const window_id = int(row.window_id);
    if (pid === undefined || window_id === undefined) continue;
    const listed: ListedWindow = {
      pid,
      window_id,
      app_name: typeof row.app_name === "string" ? row.app_name : "",
      z_index: int(row.z_index) ?? null,
    };
    const frame = frameOf(row);
    if (frame) listed.frame = frame;
    out.push(listed);
  }
  return out;
}

/** A tool result that reports a refusal or an error code instead of an outcome. */
export function isCuaRefusal(parsed: Json): boolean {
  return (
    parsed.status === "refused" || parsed.refusal !== undefined || typeof parsed.code === "string"
  );
}

/**
 * The process a `launch_app` call started: its `pid`, else the first entry of
 * a `pids` array. Undefined for any other tool, output that is not a JSON
 * object, or a refusal.
 */
export function cuaLaunchedProcess(tool: string, stdout: string): { pid: number } | undefined {
  if (tool !== "launch_app") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || isCuaRefusal(parsed)) return undefined;
  const pid = int(parsed.pid) ?? (Array.isArray(parsed.pids) ? int(parsed.pids[0]) : undefined);
  return pid !== undefined && pid > 0 ? { pid } : undefined;
}

/**
 * The `set_window_frame` arguments for one window: omitted fields of `frame`
 * come from `current`, and every number is rounded to an integer. Throws on a
 * pid or window id that is not a positive integer, or a frame value that is
 * not finite.
 */
export function windowFrameArgs(
  window: WindowRef,
  current: Rect,
  frame: Partial<Rect>,
): WindowRef & Rect {
  const pid = requirePositiveInteger("pid", window.pid);
  const window_id = requirePositiveInteger("window_id", window.window_id);
  const pick = (key: keyof Rect): number => {
    const value = frame[key] ?? current[key];
    if (typeof value !== "number" || !Number.isFinite(value))
      throw new Error(`${key} must be a finite number, got ${String(value)}.`);
    return Math.round(value);
  };
  const width = pick("width");
  const height = pick("height");
  if (width < 1 || height < 1)
    throw new Error(`width and height must be at least 1, got ${width} by ${height}.`);
  return { pid, window_id, x: pick("x"), y: pick("y"), width, height };
}

/** App names of the Chromium browsers the driver can attach to: Chrome, Chromium, Edge, Brave. */
export const SUPPORTED_BROWSER_APP = /\b(?:chrome|chromium|msedge|microsoft[- ]edge|brave)\b/i;

/**
 * The pid of the person's front-most supported browser: the highest
 * `z_index` among its windows. When no window reports a stacking order, a
 * single browser process is still unambiguous; several are refused.
 */
export function pickFrontBrowser(windows: ListedWindow[]): number {
  const browsers = windows.filter((w) => SUPPORTED_BROWSER_APP.test(w.app_name));
  if (browsers.length === 0)
    throw new Error(
      "No window of a supported browser (Chrome, Chromium, Edge or Brave) is open; open the browser first or pass its pid.",
    );
  let front: ListedWindow | undefined;
  for (const w of browsers)
    if (w.z_index !== null && (front === undefined || w.z_index > (front.z_index ?? -Infinity)))
      front = w;
  if (front) return front.pid;
  const pids = new Set(browsers.map((w) => w.pid));
  if (pids.size === 1) return browsers[0]?.pid as number;
  throw new Error(
    `Several browser processes are open (${[...pids].join(", ")}) and the window stacking order is unknown; pass the browser's pid.`,
  );
}

/** PowerShell that prints the Windows default-browser association for https links (e.g. `ChromeHTML`). */
export const DEFAULT_BROWSER_SCRIPT =
  "(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice').ProgId";

/**
 * The app-name pattern of the browser a default-browser identifier names
 * (a Windows ProgId such as `ChromeHTML`, or a Linux desktop entry such as
 * `brave-browser.desktop`), or undefined when it is not a supported browser.
 */
export function defaultBrowserPattern(identifier: string): RegExp | undefined {
  const id = identifier.trim().toLowerCase();
  if (id.includes("brave")) return /\bbrave\b/i;
  if (id.includes("edge")) return /\b(?:msedge|microsoft[- ]edge)\b/i;
  if (id.includes("chromium")) return /\bchromium\b/i;
  if (id.includes("chrome")) return /\bchrome\b/i;
  return undefined;
}

/**
 * The browser process to open a window in: the person's default browser when
 * it is running, else their front-most supported browser. The front-most one
 * alone is a poor guide, because it may be a second browser they keep for
 * other accounts.
 */
export function pickBrowser(windows: ListedWindow[], preferred?: RegExp): number {
  if (preferred) {
    const matching = windows.filter(
      (w) => SUPPORTED_BROWSER_APP.test(w.app_name) && preferred.test(w.app_name),
    );
    if (matching.length > 0) return pickFrontBrowser(matching);
  }
  return pickFrontBrowser(windows);
}

/** The URL to open, defaulting to `about:blank`; anything but http(s) or about: is refused. */
export function checkBrowserUrl(url: string | undefined): string {
  const value = url ?? "about:blank";
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Not a valid URL: ${value}`);
  }
  if (!["http:", "https:", "about:"].includes(parsed.protocol))
    throw new Error(
      `Refusing to open ${parsed.protocol} URLs in the browser; only http:, https: and about: are allowed.`,
    );
  return value;
}

const psQuote = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** PowerShell that starts `<exe> [--profile-directory=<profile>] --new-window <url>`. */
export function newWindowScript(executable: string, url: string, profile?: string): string {
  if (profile !== undefined && !/^[\w .-]+$/.test(profile))
    throw new Error(`Not a browser profile directory name: ${profile}`);
  // Start-Process joins its arguments with spaces, so a name with one carries its own quotes.
  const args = [
    ...(profile !== undefined ? [`"--profile-directory=${profile}"`] : []),
    "--new-window",
    url,
  ];
  return `Start-Process -FilePath ${psQuote(executable)} -ArgumentList ${args.map(psQuote).join(",")}`;
}

function requirePositiveInteger(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer, got ${String(value)}.`);
  return value;
}

/** PowerShell that prints the executable path of process `pid`. */
export function processPathScript(pid: number): string {
  return `(Get-Process -Id ${requirePositiveInteger("pid", pid)}).Path`;
}

/**
 * PowerShell that asks one window to close (WM_CLOSE, posted so nothing comes
 * forward) only when it still belongs to `pid`, so a reused handle is never
 * closed. Prints True when the message was posted.
 */
export function closeWindowScript(window: WindowRef): string {
  const pid = requirePositiveInteger("pid", window.pid);
  const handle = requirePositiveInteger("window_id", window.window_id);
  return (
    "Add-Type -Namespace H -Name W -MemberDefinition '" +
    '[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l); ' +
    '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);' +
    "'; $p=0; " +
    `[void][H.W]::GetWindowThreadProcessId([IntPtr]${handle},[ref]$p); ` +
    `if ($p -eq ${pid}) { [H.W]::PostMessage([IntPtr]${handle},0x0010,[IntPtr]::Zero,[IntPtr]::Zero) }`
  );
}

/** PowerShell that prints True when the window is open in that process, else False. */
export function windowExistsScript(window: WindowRef): string {
  const pid = requirePositiveInteger("pid", window.pid);
  const handle = requirePositiveInteger("window_id", window.window_id);
  return (
    "Add-Type -Namespace H -Name E -MemberDefinition '" +
    '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);' +
    "'; $p=0; " +
    `[void][H.E]::GetWindowThreadProcessId([IntPtr]${handle},[ref]$p); $p -eq ${pid}`
  );
}

/** Win32 calls the tab scripts share, compiled as `[H.T]`. */
const TAB_WINDOW_API =
  "Add-Type -Namespace H -Name T -ReferencedAssemblies Accessibility " +
  "-UsingNamespace System.Text,System.Collections.Generic,Accessibility -MemberDefinition '" +
  [
    "public delegate bool EachWindow(IntPtr h, IntPtr l);",
    '[DllImport("user32.dll")] static extern bool EnumWindows(EachWindow f, IntPtr l);',
    '[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
    '[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
    '[DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);',
    '[DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);',
    '[DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool on);',
    '[DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();',
    '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int t, uint f);',
    '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
    '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    // The browser window used last: the top-most one of this process that is not `not`.
    "public static IntPtr Browser(uint pid, IntPtr not) { IntPtr r = IntPtr.Zero; EnumWindows((h, l) => { " +
      "uint p; GetWindowThreadProcessId(h, out p); if (p != pid || h == not || !IsWindowVisible(h)) return true; " +
      "var s = new StringBuilder(512); GetWindowText(h, s, 512); " +
      'if (!System.Text.RegularExpressions.Regex.IsMatch(s.ToString(), " - (Google Chrome|Chromium|Brave|Microsoft.*Edge)$")) return true; ' +
      "r = h; return false; }, IntPtr.Zero); return r; }",
    // Windows lets only the front window's own input queue hand the front over.
    "static void Front(IntPtr h) { uint q, of = GetWindowThreadProcessId(GetForegroundWindow(), out q), me = GetCurrentThreadId(); " +
      "AttachThreadInput(me, of, true); SetForegroundWindow(h); AttachThreadInput(me, of, false); }",
    // Make `browser` the one used last, put it back where it was in the stack, and give `to` the
    // front. The browser can take it once more a moment later, so look until `to` has held it for
    // half a second. A third window in front is the person's own move and ends this.
    "public static void HandBack(IntPtr browser, IntPtr agent, IntPtr to) { if (browser != IntPtr.Zero && browser != to) { " +
      "IntPtr above = GetWindow(browser, 3); Front(browser); System.Threading.Thread.Sleep(150); Front(to); " +
      "if (above != IntPtr.Zero) SetWindowPos(browser, above, 0, 0, 0, 0, 0x13); } else Front(to); " +
      "for (int i = 0, held = 0; i < 12 && held < 5; i++) { System.Threading.Thread.Sleep(100); IntPtr now = GetForegroundWindow(); " +
      "if (now == to) held++; else if (now == browser || now == agent) { held = 0; Front(to); } else return; } }",
    '[DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr h, uint id, ref Guid g, [MarshalAs(UnmanagedType.Interface)] out object o);',
    '[DllImport("oleacc.dll")] static extern int AccessibleChildren(IAccessible a, int s, int n, [Out] object[] c, out int got);',
    "static int Role(IAccessible a) { try { return Convert.ToInt32(a.get_accRole(0)); } catch { return 0; } }",
    // 37 is a tab; 15 is a page, whose own content is never read.
    "static void Walk(IAccessible a, List<IAccessible> found, int depth) { int n = 0, got; " +
      "try { n = a.accChildCount; } catch { return; } if (n <= 0 || depth > 25) return; " +
      "var c = new object[n]; if (AccessibleChildren(a, 0, n, c, out got) < 0) return; " +
      "for (int i = 0; i < got; i++) { var k = c[i] as IAccessible; if (k == null) continue; int r = Role(k); " +
      "if (r == 37) found.Add(k); else if (r != 15) Walk(k, found, depth + 1); } }",
    "static List<IAccessible> Tabs(IntPtr h) { var found = new List<IAccessible>(); object o; " +
      'var g = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); ' +
      "if (AccessibleObjectFromWindow(h, 0, ref g, out o) >= 0 && o is IAccessible) Walk((IAccessible)o, found, 0); return found; }",
    "public static int Count(IntPtr h) { return Tabs(h).Count; }",
    // The default action of a tab selects it; state bit 2 says it already is.
    "public static bool Show(IntPtr h, string session, int index) { foreach (var t in Tabs(h)) { string n; " +
      'try { n = t.get_accName(0) ?? ""; } catch { continue; } ' +
      'if (!n.Contains("Playwright") || !n.Contains(session) || index-- > 0) continue; ' +
      "if ((Convert.ToInt32(t.get_accState(0)) & 2) == 0) t.accDoDefaultAction(0); return true; } return false; }",
    'static string Name(IAccessible a) { try { return a.get_accName(0) ?? ""; } catch { return ""; } }',
    // A tab names its group last. Another agent's name can start with this one's.
    'static bool Own(IAccessible t, string group) { string n = Name(t), g = "Part of group " + group; int i = n.LastIndexOf(g); ' +
      "return i >= 0 && (i + g.Length == n.Length || !(char.IsLetterOrDigit(n[i + g.Length]) || n[i + g.Length] == (char)45)); }",
    "public static int Own(IntPtr h, string group) { int n = 0; foreach (var t in Tabs(h)) if (Own(t, group)) n++; return n; }",
    // 43 is a button. Its default action presses it without the mouse.
    "static bool Press(IAccessible a, string name, int depth) { int n = 0, got; " +
      "try { n = a.accChildCount; } catch { return false; } if (n <= 0 || depth > 25) return false; " +
      "var c = new object[n]; if (AccessibleChildren(a, 0, n, c, out got) < 0) return false; " +
      "for (int i = 0; i < got; i++) { var k = c[i] as IAccessible; if (k == null) continue; int r = Role(k); " +
      "if (r == 43 && Name(k) == name) { k.accDoDefaultAction(0); return true; } " +
      "if (r != 15 && Press(k, name, depth + 1)) return true; } return false; }",
    "public static bool CloseOne(IntPtr h, string group) { foreach (var t in Tabs(h)) " +
      'if (Own(t, group)) return Press(t, "Close", 0); return false; }',
    // Closing a group's last tab asks first; saying no there would keep the tab.
    "public static bool Confirm(uint pid) { bool done = false; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); " +
      "if (p != pid || !IsWindowVisible(h)) return true; var s = new StringBuilder(512); GetWindowText(h, s, 512); " +
      'if (s.ToString() != "Close tab and delete group?") return true; object o; ' +
      'var g = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); ' +
      "if (AccessibleObjectFromWindow(h, 0, ref g, out o) >= 0 && o is IAccessible) " +
      'done = Press((IAccessible)o, "Delete group", 0); return !done; }, IntPtr.Zero); return done; }',
  ].join(" ") +
  "'; ";

/**
 * PowerShell that shows one tab of a window, then raises the window without
 * activating it. The tab is the `index`-th whose accessible name carries its
 * Playwright tab group and `session`. It is selected through its accessible
 * default action, which sends no input and leaves the front window alone; UI
 * Automation's `Select` on the same tab brings the browser forward. Only a
 * window that still belongs to `pid` is touched.
 *
 * Afterwards, if the agent's window has the front, it goes to `returnTo`, or
 * else to the window that had it when this ran. Handing it back also makes the
 * person's own browser window the one used last again: the browser opens a link
 * from another program in the window used last, and in the agent's window it
 * would join the agent's tabs. `opened` does that even when the person has
 * already moved to another program. Prints True when the tab was shown.
 */
export function showTabScript(
  window: WindowRef,
  session: string,
  index: number,
  options: { returnTo?: number; opened?: boolean } = {},
): string {
  const pid = requirePositiveInteger("pid", window.pid);
  const handle = requirePositiveInteger("window_id", window.window_id);
  if (!Number.isInteger(index) || index < 0)
    throw new Error(`index must be a whole number, got ${String(index)}.`);
  const { returnTo, opened } = options;
  const front =
    returnTo !== undefined
      ? `[IntPtr]${requirePositiveInteger("returnTo", returnTo)}`
      : "[H.T]::GetForegroundWindow()";
  return (
    TAB_WINDOW_API +
    `$p=0; $h=[IntPtr]${handle}; $f=${front}; [void][H.T]::GetWindowThreadProcessId($h,[ref]$p); ` +
    `if ($p -eq ${pid}) { $b=[H.T]::Browser($p,$h); ` +
    // The extension groups a new tab a moment after it opens.
    "for ($i=0; $i -lt 8; $i++) { " +
    `if ([H.T]::Show($h,${psQuote(session)},${index})) { ` +
    // Windows ignores a plain raise from a program that is not in front, so make
    // the window topmost and at once normal again. 0x13: no size, move or activation.
    "foreach ($z in -1,-2) { [void][H.T]::SetWindowPos($h,[IntPtr]$z,0,0,0,0,0x13) }; $true; break }; " +
    "Start-Sleep -Milliseconds 250 }; " +
    // A tab the browser just opened can bring its window forward a moment later.
    "Start-Sleep -Milliseconds 300; $now=[H.T]::GetForegroundWindow(); " +
    (opened
      ? "if ($now -ne $h) { $f=$now }; if ($f -ne $h) { [H.T]::HandBack($b,$h,$f) } }"
      : "if ($now -eq $h -and $f -ne $h) { [H.T]::HandBack($b,$h,$f) } }")
  );
}

/**
 * PowerShell that closes the tabs of one agent's tab group that are still in
 * its own window after its driver session ended, and prints how many it closed
 * (ADR 0309). It closes nothing when the group holds more than `max` tabs or
 * the window holds more than one tab outside the group (the blank one it
 * opened with), because one of them may then be the person's. The tabs are
 * closed one by one, because closing the window would save the group.
 */
export function closeGroupTabsScript(window: WindowRef, session: string, max: number): string {
  const pid = requirePositiveInteger("pid", window.pid);
  const handle = requirePositiveInteger("window_id", window.window_id);
  const limit = requirePositiveInteger("max", max);
  return (
    TAB_WINDOW_API +
    `$p=0; $n=0; $h=[IntPtr]${handle}; $g=('Playwright '+[char]0xB7+' '+${psQuote(session)}); [void][H.T]::GetWindowThreadProcessId($h,[ref]$p); ` +
    `if ($p -eq ${pid}) { $k=[H.T]::Own($h,$g); if ($k -ge 1 -and $k -le ${limit} -and ([H.T]::Count($h) - $k) -le 1) { ` +
    "while ($n -lt $k -and [H.T]::CloseOne($h,$g)) { " +
    "for ($i=0; $i -lt 12; $i++) { Start-Sleep -Milliseconds 250; [void][H.T]::Confirm($p); if ([H.T]::Own($h,$g) -lt ($k-$n)) { break } }; " +
    "if ([H.T]::Own($h,$g) -ge ($k-$n)) { break }; $n++ } } }; $n"
  );
}

/**
 * PowerShell that prints how many tabs a window holds, waiting up to 1.5 s for
 * tabs that are closing until one is left. Prints nothing when the window is
 * gone or belongs to another process.
 */
export function tabCountScript(window: WindowRef): string {
  const pid = requirePositiveInteger("pid", window.pid);
  const handle = requirePositiveInteger("window_id", window.window_id);
  return (
    TAB_WINDOW_API +
    `$p=0; $h=[IntPtr]${handle}; [void][H.T]::GetWindowThreadProcessId($h,[ref]$p); ` +
    `if ($p -eq ${pid}) { for ($i=0; $i -lt 6; $i++) { $k=[H.T]::Count($h); if ($k -eq 1) { break }; Start-Sleep -Milliseconds 250 }; $k }`
  );
}

/** The browser's "Allow remote debugging?" prompt and its automation notice, as English builds name them. */
const DEBUGGING_PROMPT = "Allow remote debugging?";
const AUTOMATION_NOTICE = " is being controlled by automated test software";

/**
 * PowerShell that cleans up after a debugging client has gone (ADR 0300).
 *
 * A browser that asks before each connection counts one when the person presses
 * Allow, even if the client has already left. That count never returns to zero,
 * so the automation notice stays in every window until the browser restarts or
 * its remote debugging setting is turned off and on.
 * This cancels each prompt that no client waits for, then says whether the
 * notice is still showing. Prints `cancelled=<n> notice=<True|False>`, or
 * `busy` without touching anything when a client holds a connection to the
 * process's debugging port, because the prompt may then be that client's.
 */
export function settleDebuggingScript(processId: number): string {
  const pid = requirePositiveInteger("pid", processId);
  return (
    "Add-Type -Namespace H -Name D -ReferencedAssemblies Accessibility " +
    "-UsingNamespace System.Text,System.Collections.Generic,Accessibility -MemberDefinition '" +
    [
      "public delegate bool EachWindow(IntPtr h, IntPtr l);",
      '[DllImport("user32.dll")] static extern bool EnumWindows(EachWindow f, IntPtr l);',
      '[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
      '[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
      '[DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr h, uint id, ref Guid g, [MarshalAs(UnmanagedType.Interface)] out object o);',
      '[DllImport("oleacc.dll")] static extern int AccessibleChildren(IAccessible a, int s, int n, [Out] object[] c, out int got);',
      "static int Role(IAccessible a) { try { return Convert.ToInt32(a.get_accRole(0)); } catch { return 0; } }",
      'static string Name(IAccessible a) { try { return a.get_accName(0) ?? ""; } catch { return ""; } }',
      "static List<IntPtr> Windows(uint pid) { var r = new List<IntPtr>(); EnumWindows((h, l) => { uint p; " +
        "GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) r.Add(h); return true; }, IntPtr.Zero); return r; }",
      "static IAccessible Root(IntPtr h) { object o; " +
        'var g = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); ' +
        "return AccessibleObjectFromWindow(h, 0, ref g, out o) >= 0 ? o as IAccessible : null; }",
      // The first descendant `want` accepts. 15 is a page, whose own content is never read.
      "static IAccessible Find(IAccessible a, Func<IAccessible, bool> want, int depth) { int n = 0, got; " +
        "try { n = a.accChildCount; } catch { return null; } if (n <= 0 || depth > 25) return null; " +
        "var c = new object[n]; if (AccessibleChildren(a, 0, n, c, out got) < 0) return null; " +
        "for (int i = 0; i < got; i++) { var k = c[i] as IAccessible; if (k == null) continue; if (want(k)) return k; " +
        "if (Role(k) == 15) continue; var f = Find(k, want, depth + 1); if (f != null) return f; } return null; }",
      // 43 is a button.
      "public static bool Cancel(uint pid) { foreach (var h in Windows(pid)) { var root = Root(h); if (root == null) continue; " +
        `Func<IAccessible, bool> prompt = k => Name(k) == "${DEBUGGING_PROMPT}" && k.accChildCount > 0; ` +
        "var d = prompt(root) ? root : Find(root, prompt, 0); if (d == null) continue; " +
        'var b = Find(d, k => Role(k) == 43 && Name(k) == "Cancel", 0); if (b == null) continue; ' +
        "b.accDoDefaultAction(0); return true; } return false; }",
      "public static bool Notice(uint pid) { foreach (var h in Windows(pid)) { var root = Root(h); if (root == null) continue; " +
        `if (Find(root, k => Name(k).EndsWith("${AUTOMATION_NOTICE}"), 0) != null) return true; } return false; }`,
    ].join(" ") +
    `'; $t=@(Get-NetTCPConnection -OwningProcess ${pid} -ErrorAction SilentlyContinue); ` +
    "$ports=@($t | Where-Object { $_.State -eq 'Listen' } | ForEach-Object { $_.LocalPort }); " +
    "if (@($t | Where-Object { $_.State -eq 'Established' -and $ports -contains $_.LocalPort }).Count -gt 0) { 'busy' } else { " +
    // Prompts queue, so the next one shows once this one is gone.
    `$n=0; while ($n -lt 20 -and [H.D]::Cancel(${pid})) { $n++; Start-Sleep -Milliseconds 400 }; ` +
    // The notice of a connection that just closed takes a moment to leave.
    `for ($i=0; $i -lt 6; $i++) { $k=[H.D]::Notice(${pid}); if (-not $k) { break }; Start-Sleep -Milliseconds 400 }; ` +
    '"cancelled=$n notice=$k" }'
  );
}

/** What `settleDebuggingScript` printed, or undefined when it changed and learned nothing. */
export function parseSettled(stdout: string): { cancelled: number; notice: boolean } | undefined {
  const m = /^cancelled=(\d+) notice=(True|False)$/m.exec(stdout.trim());
  return m ? { cancelled: Number(m[1]), notice: m[2] === "True" } : undefined;
}

/** PowerShell that prints the handle of the window in front. */
export const FRONT_WINDOW_SCRIPT =
  "Add-Type -Namespace H -Name F -MemberDefinition '" +
  '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();' +
  "'; [int64][H.F]::GetForegroundWindow()";
