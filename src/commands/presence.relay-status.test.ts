import { describe, expect, test } from "bun:test";
import type { RelayStatus } from "../core/presence/relay-status.ts";
import { formatRelayStatus } from "./presence.ts";

const status: RelayStatus = {
  generated_at: "2026-01-01T01:00:00.000Z",
  machine: "machine-local",
  presence_enabled: true,
  sharing: { allowed: true },
  relay: { configured: true, url: "wss://relay.test" },
  room: { id_prefix: "abcd1234", salted: false },
  daemon: {
    pid_record: { pid: 42, url: "wss://relay.test", started_at: "2026-01-01T00:00:00.000Z" },
    pid_alive: true,
    running: true,
    url_matches_config: true,
    started_at: "2026-01-01T00:00:00.000Z",
    uptime_secs: 3600,
    code: "0.1.0@abc",
    code_current: true,
  },
  lock: { state: "held", endpoint: "loopback_tcp", port: 23456 },
  log: {
    source: "shared",
    truncated: false,
    history_complete: true,
    oldest_record_at: "2025-12-31T00:00:00.000Z",
    files_read: 1,
    last_connected: {
      at: "2026-01-01T00:59:00.000Z",
      event: "relay.lifecycle",
      phase: "connected",
      message: "connected",
      fields: {},
    },
    last_disconnected: {
      at: "2026-01-01T00:58:59.000Z",
      event: "relay.disconnected",
      phase: "disconnected",
      message: "disconnected",
      fields: { code: 1006 },
    },
    last_idle_exit: null,
    last_superseded: null,
    last_error: null,
    since_daemon_start: { connects: 2, disconnects: 1 },
  },
  relay_cache: [
    {
      machine: "machine-b",
      self: false,
      published_at: "2026-01-01T00:59:30.000Z",
      age_secs: 30,
      stale: false,
      agents: 2,
    },
  ],
  git_refs: [],
  publish_state: null,
};

describe("formatRelayStatus", () => {
  test("says why this machine shares nothing", () => {
    const refused = { allowed: false, visibility: "public", reason: "not shared: public" } as const;
    expect(formatRelayStatus({ ...status, sharing: refused })).toContain("not shared: public");
    expect(formatRelayStatus(status)).not.toContain("not shared");
  });

  test("summarizes relay, daemon, last events and peers in plain lines", () => {
    const text = formatRelayStatus(status);
    expect(text).toContain("relay: wss://relay.test");
    expect(text).toContain("room: abcd1234…");
    expect(text).toContain("daemon: running, pid 42");
    expect(text).toContain("last disconnect: ");
    expect(text).toContain("(code 1006)");
    expect(text).toContain("last idle exit: never");
    expect(text).toContain("since daemon start: 2 connects, 1 disconnects logged");
    expect(text).toContain("  machine-b  2 agents, published ");
    expect(text).toContain("git refs: none");
    expect(text).toContain("last git publish: never");
    expect(text.endsWith("\n")).toBeTrue();
  });

  test("incomplete or capped history is called out", () => {
    const text = formatRelayStatus({
      ...status,
      log: { ...status.log, truncated: true, history_complete: false },
    });
    expect(text).toContain(
      "(incomplete: log history reaches back only to 2025-12-31T00:00:00.000Z)",
    );
    expect(text).toContain("log: read stopped at its size limit; older events not shown");
  });

  test("a daemon on old or unrecorded code says how to replace it", () => {
    const older = formatRelayStatus({
      ...status,
      daemon: { ...status.daemon, code: "0.1.0@old", code_current: false },
    });
    expect(older).toContain("(runs older code 0.1.0@old; it will not replace itself: stop pid 42");
    const unrecorded = formatRelayStatus({
      ...status,
      daemon: { ...status.daemon, code: null, code_current: false },
    });
    expect(unrecorded).toContain("(runs code from before code identity;");
    expect(formatRelayStatus(status)).not.toContain("will not replace itself");
  });

  test("an unconfigured relay says so", () => {
    const text = formatRelayStatus({
      ...status,
      relay: { configured: false, url: null },
      daemon: { ...status.daemon, pid_record: null, pid_alive: false, running: false },
    });
    expect(text).toContain("relay: not configured (git-refs transport only)");
    expect(text).toContain("daemon: not running\n");
  });

  test("an unavailable instance lock names its reason and port", () => {
    const text = formatRelayStatus({
      ...status,
      lock: {
        state: "unavailable",
        endpoint: "loopback_tcp",
        port: 23456,
        reason: "port_in_use_by_other_program",
        at: "2026-01-01T00:59:30.000Z",
      },
    });
    expect(text).toContain(
      "instance lock: unavailable (port_in_use_by_other_program, port 23456); the relay will not connect",
    );
    expect(formatRelayStatus(status)).not.toContain("instance lock");
  });
});
