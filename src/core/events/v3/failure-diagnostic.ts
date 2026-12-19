import type { CommandErrorClass } from "./live-observation.ts";

// All emitted strings are constants. An unknown code, exit status, file name,
// exception message or quoted example is never itself a diagnosis.
type Diagnosis = Exclude<
  CommandErrorClass,
  "search_no_match" | "diagnostic_absent" | "diagnostic_unrecognized" | "exit_status_only"
>;

const codes = new Map<string, Diagnosis>([
  ["EACCES", "permission_denied"],
  ["EPERM", "permission_denied"],
  ["FORBIDDEN", "permission_denied"],
  ["ACCESS_DENIED", "permission_denied"],
  ["PERMISSION_DENIED", "permission_denied"],
  ["UNAUTHORIZED", "authentication_required"],
  ["UNAUTHENTICATED", "authentication_required"],
  ["AUTHENTICATION_REQUIRED", "authentication_required"],
  ["AUTH_REQUIRED", "authentication_required"],
  ["LOGIN_REQUIRED", "authentication_required"],
  ["NO_CREDENTIALS", "authentication_required"],
  ["MISSING_CREDENTIALS", "authentication_required"],
  ["BROWSER_BINDING_STALE", "browser_binding_stale"],
  ["PERSON_ACTIVE", "desktop_in_use"],
  ["INVALID_TOKEN", "authentication_required"],
  ["RATE_LIMITED", "rate_limited"],
  ["TOO_MANY_REQUESTS", "rate_limited"],
  ["NOT_FOUND", "resource_not_found"],
  ["INVALID_ARGUMENT", "invalid_argument"],
  ["MISSING_ARGUMENT", "missing_argument"],
  ["MISSING_OPTION", "missing_option"],
  ["UNKNOWN_OPTION", "unknown_option"],
  ["INVALID_ARGUMENTS", "invalid_argument"],
  ["ENOENT", "file_not_found"],
  ["ENOTDIR", "not_directory"],
  ["EISDIR", "is_directory"],
  ["ENOSPC", "storage_full"],
  ["EROFS", "read_only_filesystem"],
  ["EEXIST", "file_exists"],
  ["ECONNREFUSED", "connection_refused"],
  ["ECONNRESET", "connection_lost"],
  ["EPIPE", "broken_pipe"],
  ["ENETUNREACH", "network_unreachable"],
  ["EHOSTUNREACH", "network_unreachable"],
  ["EADDRINUSE", "address_in_use"],
  ["ENOTFOUND", "dns_error"],
  ["EAI_AGAIN", "dns_error"],
  ["ETIMEDOUT", "request_timeout"],
  ["TIMEOUT", "request_timeout"],
  ["TIMED_OUT", "request_timeout"],
  ["DEADLINE_EXCEEDED", "request_timeout"],
  ["CERT_HAS_EXPIRED", "invalid_certificate"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "invalid_certificate"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "invalid_certificate"],
  ["MODULE_NOT_FOUND", "module_not_found"],
  ["ERR_MODULE_NOT_FOUND", "module_not_found"],
]);

function statusClass(status: unknown): Diagnosis | undefined {
  if (typeof status === "string" && /^[45]\d\d$/.test(status)) status = Number(status);
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599)
    return;
  switch (status) {
    case 400:
    case 422:
      return "request_invalid";
    case 401:
      return "authentication_required";
    case 403:
      return "permission_denied";
    case 404:
    case 410:
      return "resource_not_found";
    case 408:
    case 504:
      return "request_timeout";
    case 409:
      return "request_conflict";
    case 429:
      return "rate_limited";
    default:
      return status >= 500 ? "http_server_error" : "http_error";
  }
}

const exceptions = new Map<string, Diagnosis>([
  ["KeyError", "python_key_error"],
  ["ModuleNotFoundError", "module_not_found"],
  ["FileNotFoundError", "file_not_found"],
  ["PermissionError", "permission_denied"],
  ["ConnectionRefusedError", "connection_refused"],
  ["ConnectionResetError", "connection_lost"],
  ["TimeoutError", "request_timeout"],
  ["SyntaxError", "syntax_error"],
  ["TypeError", "type_error"],
  ["ValueError", "invalid_value"],
  ["NameError", "name_error"],
  ["ReferenceError", "name_error"],
  ["AssertionError", "assertion_failed"],
]);

const signatures: readonly [RegExp, Diagnosis][] = [
  [/^(?:file does not exist|no such file or directory)(?:[.:,]|$)/i, "file_not_found"],
  [
    /^(?:permission denied|access denied|operation not permitted|forbidden)(?:[.:,]|$)/i,
    "permission_denied",
  ],
  [
    /^(?:authentication required|unauthorized|not authenticated)(?:[.:,]|$)/i,
    "authentication_required",
  ],
  [/^(?:too many requests|rate limit exceeded)(?:[.:,]|$)/i, "rate_limited"],
  [
    /^(?:(?:the )?(?:request|connection|operation) timed out|timeout exceeded)(?:[.:,]|$)/i,
    "request_timeout",
  ],
  [/^(?:cannot find module|cannot find package) ['"]/i, "module_not_found"],
  [/^(?:unknown|unrecognized|invalid) option(?:\s|:|$)/i, "unknown_option"],
  [/^(?:bash|sh|zsh): (?:line \d+: )?[^:]+: command not found$/, "command_not_found"],
  [
    /^(?:bash|sh|zsh|ls|cat|cp|mv|rm|stat|grep|sed|head|tail|find): .+: No such file or directory$/,
    "file_not_found",
  ],
  [
    /^(?:bash|sh|zsh|ls|cat|cp|mv|rm|stat|grep|sed|head|tail|find): .+: Permission denied$/,
    "permission_denied",
  ],
];

function textClass(input: string): Diagnosis | undefined {
  // Use bounded ends, never scan arbitrary lines for words or bare numbers.
  const tail = input.slice(-4096).trimEnd();
  if (
    /(?:^|\n)Traceback \(most recent call last\):\r?\n {2}File "[^"\r\n]+", line \d+\b/.test(tail)
  ) {
    const type = /^([A-Za-z]+Error)(?::|$)/.exec(tail.slice(tail.lastIndexOf("\n") + 1))?.[1];
    return type ? exceptions.get(type) : undefined;
  }
  // Some adapters prepend stdout to stderr. Only recognize distinctive
  // diagnostic records there, not isolated words, statuses or help text.
  if (
    /^error: too many arguments for '[^'\r\n]+'\. Expected \d+ arguments?[^\r\n]*\bgot \d+\.\r?$/im.test(
      tail,
    )
  )
    return "invalid_argument";
  const callLog = /\bTimeout \d+ms exceeded\.\r?\nCall log:/i.exec(tail);
  if (callLog) {
    // Keep the operation and the change in matched element, never the selector or page text.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal color codes from the browser log
    const log = tail.slice(callLog.index + callLog[0].length).replace(/\x1b\[[0-9;]*m/g, "");
    if (
      /^[ \t]*- waiting for getByText\([^\r\n]+\)(?:\.first\(\))? to be hidden[ \t]*\r?$/m.test(log)
    ) {
      const matches = Array.from(
        log.matchAll(/^[ \t]*(?:\d+ × )?locator resolved to visible <([a-z0-9]+)\b/gim),
        (match) => match[1]!.toLowerCase(),
      );
      if (
        matches.at(-1) === "p" &&
        matches.some((tag) => ["button", "label", "span"].includes(tag))
      )
        return "browser_text_match_changed";
      return "browser_text_wait_timeout";
    }
    return "request_timeout";
  }
  const head = input
    .slice(0, 1024)
    .trimStart()
    .replace(/^Exit code [1-9]\d{0,2}\r?\n/, "");
  const line = head
    .split(/\r?\n/, 1)[0]!
    .trim()
    .replace(/^(?:error|fatal):\s*/i, "");
  const status = /^HTTP(?:\/[\d.]+| error| status(?: code)?)?[: ]+([45]\d\d)\b/i.exec(line);
  if (status) return statusClass(status[1]);
  const systemCode = /^(?:(?:connect|getaddrinfo|read|write) )?(E[A-Z0-9_]+)(?=[: ,]|$)/.exec(line);
  if (systemCode) return codes.get(systemCode[1]!);
  for (const [pattern, reason] of signatures) if (pattern.test(line)) return reason;
  return undefined;
}

// Permit a complete structured error at the end of a failed tool's message.
// Never interpret an arbitrary row, an example in prose or an incomplete JSON fragment.
function finalVerdict(input: string): unknown {
  const tail = input.slice(-8192).trimEnd();
  if (!tail.endsWith("}")) return;
  const start = tail.lastIndexOf("\n{") + 1;
  if (start === 0 && input.length > 8192) return;
  const json = tail.slice(start).trimStart();
  if (!json.startsWith("{")) return;
  try {
    const result = JSON.parse(json);
    if (
      result.ok === false ||
      result.success === false ||
      result.outcome === "failed" ||
      (result.status === "refused" && typeof result.refusal === "object") ||
      (result.error && typeof result.error === "object")
    )
      return result;
  } catch {
    // Truncated JSON is not evidence.
  }
  return undefined;
}

// Read only fixed, own data properties. An error can be an Error instance, a
// cyclic SDK envelope, or an object with getters that would perform more work.
function field(input: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(input, key)?.value;
}

const codeFields = [
  "code",
  "errno",
  "error_code",
  "errorCode",
  "failure_type",
  "failureType",
  "reason",
  "status",
  "error",
] as const;
const statusFields = ["statusCode", "status_code", "httpStatus", "http_status", "status"] as const;
const causes = [
  "error",
  "cause",
  "response",
  "details",
  "errors",
  "stderr",
  "error_message",
  "errorMessage",
  "message",
  "reason",
] as const;
export const DIAGNOSTIC_FIELDS = Object.freeze([
  ...new Set([...codeFields, ...statusFields, ...causes]),
]);

/** Call on an error or a failed verdict, never on arbitrary tool input or output. */
export function classifyFailure(input: unknown): CommandErrorClass | undefined {
  const seen = new Set<object>();
  let remaining = 24;
  function visit(value: unknown, depth: number, errorContext = false): Diagnosis | undefined {
    if (value == null || depth > 5 || remaining-- <= 0) return;
    if (typeof value === "string") {
      const verdict = finalVerdict(value);
      return verdict ? visit(verdict, depth + 1) : textClass(value);
    }
    if (typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    const status = field(value, "status");
    if (
      field(value, "ok") === true ||
      field(value, "success") === true ||
      field(value, "isError") === false ||
      status === "ok" ||
      status === "success" ||
      status === "succeeded" ||
      field(value, "outcome") === "succeeded"
    )
      return;
    for (const key of codeFields) {
      const code = field(value, key);
      if (typeof code !== "string" || code.length > 64) continue;
      const normalized = code.toUpperCase().replaceAll("-", "_");
      const reason = codes.get(normalized);
      if (reason) return reason;
      // Many providers qualify a standard error with a resource name. Only
      // accept these families in an error envelope, never a free-form reason.
      if (
        (key === "code" || key === "error_code" || key === "errorCode") &&
        (errorContext ||
          field(value, "ok") === false ||
          typeof field(value, "message") === "string") &&
        /^[A-Z][A-Z0-9_]+$/.test(normalized)
      ) {
        if (normalized.endsWith("_NOT_FOUND")) return "resource_not_found";
        if (normalized.endsWith("_PERMISSION_DENIED") || normalized.endsWith("_ACCESS_DENIED"))
          return "permission_denied";
        if (normalized.endsWith("_TIMED_OUT") || normalized.endsWith("_TIMEOUT"))
          return "request_timeout";
        if (normalized.endsWith("_RATE_LIMITED")) return "rate_limited";
      }
    }
    if (status === "refused") {
      const refusal = field(value, "refusal");
      if (refusal && typeof refusal === "object") return visit(refusal, depth + 1, true);
    }
    for (const key of statusFields) {
      const reason = statusClass(field(value, key));
      if (reason) return reason;
    }
    for (const key of causes) {
      const child = field(value, key);
      if ((key === "response" || key === "details") && typeof child !== "object") continue;
      if (key === "errors" && Array.isArray(child)) {
        for (let i = 0; i < 4; i++) {
          const reason = visit(field(child, String(i)), depth + 1, true);
          if (reason) return reason;
        }
      } else if (child !== undefined) {
        const reason = visit(child, depth + 1, key === "error" || key === "cause");
        if (reason) return reason;
      }
    }
    // A data row may have a name too. Only read exception names inside an
    // actual error envelope or from built-in runtime error types.
    const name = field(value, "name");
    if (errorContext && typeof name === "string" && name.length <= 64) return exceptions.get(name);
    const prototype = Object.getPrototypeOf(value);
    if (prototype === TypeError.prototype) return "type_error";
    if (prototype === ReferenceError.prototype) return "name_error";
    if (prototype === SyntaxError.prototype) return "syntax_error";
    return undefined;
  }

  try {
    return visit(input, 0);
  } catch {
    // A proxy can throw even on a descriptor lookup. Never disrupt the caller.
    return undefined;
  }
}
