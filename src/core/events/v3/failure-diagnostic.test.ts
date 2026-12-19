import { describe, expect, test } from "bun:test";
import { classifyFailure } from "./failure-diagnostic.ts";
import { commandErrorLabel } from "./live-observation.ts";

describe("fixed failure diagnoses", () => {
  test("reduces resource-specific codes and driver refusal envelopes to fixed reasons", () => {
    const input = { message: "private" };
    for (const [code, reason] of [
      ["record_not_found", "resource_not_found"],
      ["workspace-permission-denied", "permission_denied"],
      ["client_stream_timeout", "request_timeout"],
      ["server_rate_limited", "rate_limited"],
      ["no_credentials", "authentication_required"],
      ["person_active", "desktop_in_use"],
    ] as const)
      expect(classifyFailure({ ...input, code })).toBe(reason);
    expect(classifyFailure('{"status":"refused","refusal":{"code":"browser_binding_stale"}}')).toBe(
      "browser_binding_stale",
    );
    expect(
      classifyFailure('{"status":"success","refusal":{"code":"browser_binding_stale"}}'),
    ).toBeUndefined();
    expect(classifyFailure({ reason: "sample_not_found", ...input })).toBeUndefined();
    expect(classifyFailure({ code: "invalid_not_found_example", ...input })).toBeUndefined();
    expect(classifyFailure({ code: "search_no_match", ...input })).toBeUndefined();
    expect(
      classifyFailure(
        "### Error\nTimeoutError: Locator: Timeout 5000ms exceeded.\nCall log:\nprivate",
      ),
    ).toBe("request_timeout");
  });
  test("reads diagnostic properties through bounded nested cause chains", () => {
    const root = new Error("private", {
      cause: Object.assign(new Error("private"), { code: "ECONNRESET" }),
    });
    for (const [input, expected] of [
      [root, "connection_lost"],
      [new SyntaxError("private"), "syntax_error"],
      [new TypeError("private", { cause: { errno: "EPIPE" } }), "broken_pipe"],
      [{ error: { name: "TimeoutError", message: "private" } }, "request_timeout"],
      [{ error: { status: "permission-denied" } }, "permission_denied"],
      [{ reason: "login_required", ok: false }, "authentication_required"],
      [{ error: "invalid-argument" }, "invalid_argument"],
      [{ error: { error_code: "EACCES" } }, "permission_denied"],
      [{ errorCode: "EPERM" }, "permission_denied"],
      [{ cause: { code: "ENOENT" } }, "file_not_found"],
      [{ failure_type: "timeout" }, "request_timeout"],
      [{ failureType: "TIMED_OUT" }, "request_timeout"],
      [{ reason: "RATE_LIMITED" }, "rate_limited"],
      [
        { ok: false, errors: [{ code: "private" }, { code: "ECONNREFUSED" }] },
        "connection_refused",
      ],
      [{ error_message: "Error: getaddrinfo ENOTFOUND private" }, "dns_error"],
      [{ errorMessage: "connect ETIMEDOUT private" }, "request_timeout"],
      [{ code: "provider_error", message: "The operation timed out." }, "request_timeout"],
      ["Error: The request timed out", "request_timeout"],
      ["Operation timed out: private", "request_timeout"],
      [{ stderr: "EADDRINUSE: private" }, "address_in_use"],
      [{ message: "file does not exist" }, "file_not_found"],
      ["Exit code 1\r\nbash: line 2: private: command not found", "command_not_found"],
      ["error: ENOSPC: private", "storage_full"],
      ["fatal: unknown option '--private'", "unknown_option"],
      ["ls: private: No such file or directory", "file_not_found"],
    ] as const) {
      const result = classifyFailure(input);
      expect(result).toBe(expected);
      expect(commandErrorLabel(result)).not.toContain("private");
    }
  });

  test("uses HTTP evidence, including complete failure JSON and provider errors", () => {
    for (const [input, expected] of [
      [{ details: { statusCode: 401 } }, "authentication_required"],
      [{ error: { response: { status: 403 } } }, "permission_denied"],
      [{ cause: { httpStatus: 404 } }, "resource_not_found"],
      [{ ok: false, status_code: "409" }, "request_conflict"],
      [{ ok: false, status: 500, blocked: true }, "http_server_error"],
      [{ ok: false, http_status: 422 }, "request_invalid"],
      [{ code: "private", status: 429 }, "rate_limited"],
      ["HTTP Error 504: private", "request_timeout"],
      ["HTTP/1.1 503 Service Unavailable", "http_server_error"],
      ["Error: HTTP status 418", "http_error"],
      [
        'private\n{"error":{"code":403,"status":"PERMISSION_DENIED","message":"private"}}',
        "permission_denied",
      ],
      ['Exit code 1\nprivate\n{"ok":false,"blocked":true,"status":403}', "permission_denied"],
      [
        '{"ok":false,"error":{"message":"Error: connect ECONNREFUSED private"}}',
        "connection_refused",
      ],
    ] as const)
      expect(classifyFailure(input)).toBe(expected);
  });

  test("distinguishes a browser text wait from a request timeout without exposing the text", () => {
    const header = "### Error\nTimeoutError: Timeout 30000ms exceeded.\nCall log:\n";
    const wait = "  - waiting for getByText('private').first() to be hidden\n";
    const label = "\x1b[2m  2 × locator resolved to visible <span>private</span>\x1b[22m\n";
    const paragraph = '  3 × locator resolved to visible <p class="hint">private</p>\n';
    expect(classifyFailure(header + wait + label + paragraph)).toBe("browser_text_match_changed");
    expect(classifyFailure(header + wait + paragraph + label)).toBe("browser_text_wait_timeout");
    expect(classifyFailure(header + wait + label)).toBe("browser_text_wait_timeout");
    expect(classifyFailure(header + wait.replace("hidden", "visible") + label)).toBe(
      "request_timeout",
    );
    expect(classifyFailure(wait + label + paragraph)).toBeUndefined();
  });

  test("accepts only distinctive diagnostics after unrelated output", () => {
    const noisy = `Exit code 1\n${"private\n".repeat(10000)}`;
    expect(
      classifyFailure(
        `${noisy}error: too many arguments for 'private'. Expected 1 argument but got 4.`,
      ),
    ).toBe("invalid_argument");
    expect(classifyFailure(`${noisy}Timeout 4000ms exceeded.\nCall log:\n  - private`)).toBe(
      "request_timeout",
    );
    const trace = `${noisy}Traceback (most recent call last):\n  File "private", line 8, in run\n`;
    for (const [exception, expected] of [
      ["KeyError", "python_key_error"],
      ["ModuleNotFoundError", "module_not_found"],
      ["TypeError", "type_error"],
      ["AssertionError", "assertion_failed"],
    ] as const) {
      expect(classifyFailure(`${trace}${exception}: private`)).toBe(expected);
    }
    for (const extra of [
      "KeyError: private",
      "Timeout 10ms exceeded.",
      "The operation timed out.",
      "private: ENOENT: private",
      "HTTP 404",
      "error: too many arguments for 'private'",
    ]) {
      expect(classifyFailure(noisy + extra)).toBeUndefined();
    }
    expect(classifyFailure(`${trace}KeyError: private\nother text`)).toBeUndefined();
  });

  test("does not use ordinary payloads, embedded examples or untrusted labels", () => {
    for (const input of [
      null,
      "The operation timed out yesterday but succeeded on retry.",
      404,
      "403",
      "Exit code 1",
      "Exit code 144",
      "error: something failed",
      "private 404 notFound",
      "Error: private http 401",
      "KeyError: private",
      "ENOENTLY",
      "permission denied was a test",
      "Usage: private [options]",
      "example: HTTP 503",
      'see {"ok":false,"status":429}',
      '{"status":429}',
      '{"ok":false,"status":503',
      '{"ok":true,"error":{"status":403}}',
      { code: "search_no_match" },
      { code: "no_matches" },
      { code: "diagnostic_absent" },
      { code: "constructor" },
      { code: "private-not-found" },
      { reason: "not found in the past" },
      { name: "TimeoutError" },
      { error: { name: "PrivateError" } },
      { status: "success", message: "Permission denied" },
      { code: "__proto__" },
      { ok: false },
      { outcome: "failed" },
      { code: 144 },
      { status: "500px" },
      { statusCode: 401.5 },
      { exit_code: 403 },
      { status: 600 },
      { ok: true, statusCode: 401 },
      { success: true, error: { code: "ENOENT" } },
      { outcome: "succeeded", stderr: "Permission denied" },
      { isError: false, message: "Forbidden" },
      {
        rows: [{ status: 401 }],
        input: { error: "EACCES" },
        stdout: "HTTP 404",
        command: "ENOENT",
        output: "Error: EPERM",
      },
      { error: { response: "HTTP 404", details: "ENOENT" } },
      Object.create({ code: "ENOENT" }),
    ])
      expect(classifyFailure(input)).toBeUndefined();
  });

  test("contains cycles, deep or wide payloads, proxies and accessors", () => {
    let accessed = false;
    const obj: Record<string, unknown> = {
      get code() {
        accessed = true;
        return "EACCES";
      },
    };
    obj.cause = obj;
    expect(classifyFailure(obj)).toBeUndefined();
    expect(accessed).toBe(false);
    expect(
      classifyFailure(
        new Proxy(
          {},
          {
            getOwnPropertyDescriptor() {
              throw Error("private");
            },
          },
        ),
      ),
    ).toBeUndefined();
    let deep: unknown = { code: "ENOSPC" };
    for (let n = 0; n < 10000; n++) deep = { cause: deep };
    expect(classifyFailure(deep)).toBeUndefined();
    expect(
      classifyFailure({ errors: [null, null, null, null, { code: "ENOENT" }] }),
    ).toBeUndefined();
    expect(
      classifyFailure({ code: "X".repeat(100000), error: "private ".repeat(100000) }),
    ).toBeUndefined();
  });
});
