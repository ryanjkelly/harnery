import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import type { V3HeartbeatMaterialization } from "../agents/state/live-coordination-view.ts";
import type { PositionedEventV3 } from "../events/v3/reader.ts";
import { type BroadcastFrame, projectBroadcastFrame } from "./broadcast.ts";
import { BroadcastPublisher, readBroadcastConfig } from "./broadcast-publisher.ts";

const config = {
  machine: "workstation",
  url: "https://example.invalid/events",
  token: "z".repeat(43),
};
const now = Date.now();
const iso = (offset = 0) => new Date(now + offset).toISOString();

function row(key: string): V3HeartbeatMaterialization {
  return {
    instance_id: `private-id-${key}`,
    session_id: "private-session",
    v3_instance_id: `inst_private-${key}`,
    v3_generation_id: `gen_private-${key}`,
    v3_projection_event_id: "private-event",
    v3_task_state: "set",
    schema_version: 2,
    name: key,
    model: "toy-v1",
    task: "private assignment",
    files_touched: ["private path"],
    task_state: "active",
    task_state_reason: "private reason",
    activity: "working",
    last_heartbeat: iso(),
  };
}

let seq = 0;
function evidence(key: string, event_type: string, payload: object, ms: number): PositionedEventV3 {
  return {
    event: {
      event_type,
      event_id: `private-event-${seq++}`,
      time: { observed_at: iso(ms) },
      scope: { instance_id: row(key).v3_instance_id, generation_id: row(key).v3_generation_id },
      payload,
      links: {},
    },
  } as PositionedEventV3;
}

test("frame contains only approved display fields and generation-scoped evidence", () => {
  const parent = row("First");
  const child = row("Second");
  const hidden = { ...row("Third"), last_heartbeat: iso(-601000) };
  const children = { child_generation_id: child.v3_generation_id };
  const message = {
    direction: "sent",
    peer_instance_id: child.v3_instance_id,
    body: "private message",
  };
  const signals = [
    evidence("First", "agent.started", children, -9000),
    evidence("First", "coord.message_observed", message, -16000),
    evidence("First", "coord.message_observed", message, -1100),
    evidence("First", "coord.message_observed", { ...message, direction: "received" }, -900),
    evidence(
      "Second",
      "tool.completed",
      { tool: { namespace: "test", name: "private" }, outcome: "failed", error: "private" },
      -1500,
    ),
    evidence("Second", "progress.observed", { kind: "test" }, -250),
    evidence("First", "agent.completed", { ...children, outcome: "succeeded" }, -180),
  ];
  const frame = projectBroadcastFrame(
    config,
    [parent, child, hidden],
    signals,
    { [parent.instance_id]: "Shared project", [child.instance_id]: "bad\ntitle" },
    now,
  );
  const body = JSON.stringify(frame);
  expect(body).not.toContain("private");
  expect(body).not.toContain(config.token);
  expect(frame.agents).toHaveLength(2);
  const a = frame.agents.find((x) => x.name === "First")!;
  const b = frame.agents.find((x) => x.name === "Second")!;
  expect(a.id).toMatch(/^[a-f0-9]{24}$/);
  expect(a.title).toBe("Shared project");
  expect(b.title).toBeUndefined();
  expect(b.parent).toBe(a.id);
  expect(b.parentAt).toBe(now - 9000);
  expect(b.actions.map((action) => [action.category, action.outcome])).toEqual([
    ["test", "ok"],
    ["test", "error"],
  ]);
  expect(frame.cues.map((cue) => [cue.kind, cue.from, cue.to])).toEqual([
    ["message", a.id, b.id],
    ["dependency-completed", b.id, a.id],
  ]);
  const replacement = projectBroadcastFrame(
    config,
    [parent, { ...child, v3_generation_id: "gen_new", last_heartbeat: iso() }],
    signals,
    {},
    now,
  );
  const next = replacement.agents.find((x) => x.name === "Second")!;
  expect(next.id).not.toBe(b.id);
  expect(next.parent).toBeUndefined();
  expect(next.actions).toEqual([]);
});

test("a quiet agent stays on the wall only while it has open work", () => {
  const quiet = { ...row("Quiet"), last_heartbeat: iso(-3_600_000) };
  const names = (openWork?: ReadonlySet<string>) =>
    projectBroadcastFrame(config, [quiet], [], {}, now, openWork).agents.map((a) => a.name);
  expect(names()).toEqual([]);
  expect(names(new Set([quiet.instance_id]))).toEqual(["Quiet"]);
});

test("roster stays bounded and opaque aliases rotate with credentials", () => {
  const rows = Array.from({ length: 99 }, (_, i) => row(`Member${i}`));
  const a = projectBroadcastFrame(config, rows, [], {}, now);
  const b = projectBroadcastFrame({ ...config, token: "b".repeat(43) }, rows, [], {}, now);
  expect(a.agents.length).toBe(80);
  expect(new Set([...a.agents, ...b.agents].map((agent) => agent.id)).size).toBe(160);
});

let root: string;
let path: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "broadcast-test-"));
  mkdirSync(join(root, ".harnery", "private"), { recursive: true });
  path = join(root, ".harnery", "private", "codec-broadcast.json");
});
afterEach(() => removeDir(root));
function setConfig(url: string) {
  writeFileSync(path, JSON.stringify({ ...config, url }), { mode: 0o600 });
}

test("configuration requires opt-in, private regular files and secure transport", () => {
  expect(readBroadcastConfig(root)).toBeUndefined();
  for (const url of [
    "file:///data",
    "http://example.invalid",
    "https://name:secret@example.invalid/",
    "https://example.invalid/?credential=1",
  ]) {
    setConfig(url);
    expect(readBroadcastConfig(root)).toBeUndefined();
  }
  setConfig(config.url);
  expect(readBroadcastConfig(root)).toEqual(config);
  if (process.platform !== "win32") {
    chmodSync(path, 0o644);
    expect(readBroadcastConfig(root)).toBeUndefined();
  }
});

test("config symlinks do not enable publishing", () => {
  if (process.platform === "win32") return;
  writeFileSync(`${path}.other`, JSON.stringify(config), { mode: 0o600 });
  symlinkSync(`${path}.other`, path);
  expect(readBroadcastConfig(root)).toBeUndefined();
});

test("no dashboard, single-flight authenticated publication, coalescing and shutdown", async () => {
  const frames: BroadcastFrame[] = [];
  const headers: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      frames.push((await request.json()) as BroadcastFrame);
      headers.push(request.headers.get("authorization") ?? "");
      return new Response(null, { status: 204 });
    },
  });
  try {
    setConfig(server.url.href);
    const reports: string[] = [];
    const publisher = new BroadcastPublisher(
      root,
      (status) => reports.push(status),
      () => projectBroadcastFrame(config, [row("First")], [], {}, now),
    );
    await Promise.all([publisher.tick(), publisher.tick()]);
    publisher.changed();
    await publisher.tick();
    expect(frames.length).toBe(1);
    await publisher.stop();
    await publisher.tick();
    expect(frames.map((frame) => frame.agents.length)).toEqual([1, 0]);
    expect(headers).toEqual(Array(2).fill(`Bearer ${config.token}`));
    expect(reports).toEqual([]);
  } finally {
    server.stop(true);
  }
});

test("HTTP redirects never forward credentials, failures hide sensitive details", async () => {
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      paths.push(new URL(request.url).pathname);
      return new Response(config.token, { status: 307, headers: { location: "/forbidden" } });
    },
  });
  try {
    setConfig(server.url.href);
    const reports: string[] = [];
    const publisher = new BroadcastPublisher(
      root,
      (status) => reports.push(status),
      () => projectBroadcastFrame(config, [], [], {}, now),
    );
    await publisher.tick();
    expect(paths).toEqual(["/"]);
    expect(reports).toEqual(["failed"]);
  } finally {
    server.stop(true);
  }
});

test("host guard can block every broadcast without revealing a reason", async () => {
  setConfig(config.url);
  writeFileSync(
    join(root, ".harnery", "config.jsonc"),
    JSON.stringify({ presence: { publishCheck: [process.execPath, "-e", "process.exit(1)"] } }),
  );
  const reports: string[] = [];
  const publisher = new BroadcastPublisher(
    root,
    (status) => reports.push(status),
    () => projectBroadcastFrame(config, [], [], {}, now),
  );
  await publisher.tick();
  expect(reports).toEqual(["blocked"]);
});

test("a private gateway header is pinned to one exact secure target", () => {
  const url = "https://example.invalid/ingest";
  const gateway = { endpoint: url, name: "X-Viewer-Key", value: "private" };
  for (const override of [
    { endpoint: "https://example.invalid/other" },
    { name: "Authorization" },
    { name: "X-Forwarded-Host" },
    { value: "a\nb" },
    null,
  ]) {
    writeFileSync(
      path,
      JSON.stringify({ ...config, url, gateway: override && { ...gateway, ...override } }),
      { mode: 0o600 },
    );
    expect(readBroadcastConfig(root)).toBeUndefined();
  }
  writeFileSync(path, JSON.stringify({ ...config, url, gateway }), { mode: 0o600 });
  expect(readBroadcastConfig(root)?.gateway).toEqual(gateway);
});
