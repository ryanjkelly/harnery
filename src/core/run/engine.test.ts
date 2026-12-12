import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { recordLiveLifecycleChangeV3 } from "../agents/live-authority-v3.ts";
import { evaluateStopHook } from "../agents/rules/stop-hook.ts";
import * as heartbeatWriter from "../agents/state/heartbeat-writer.ts";
import { projectCoordinationViewV3 } from "../events/v3/coordination-view.ts";
import { liveInstanceIdV3 } from "../events/v3/live-routing.ts";
import { readLedgerV3 } from "../events/v3/reader.ts";
import { runWorkflow } from "./engine.ts";
import * as childSessions from "./live-session-v3.ts";
import { WORKFLOW_TRANSCRIPT_EVENT_BYTES } from "./transcript.ts";
import type { Spawner, SpawnRequest, SpawnResult, WorkflowProof } from "./types.ts";
import { parseStageOutput, validateAgainstSchema } from "./validate.ts";

let root: string;
let scriptDir: string;
let seq = 0;

beforeEach(() => {
  const tempRoot = process.platform === "linux" ? "/tmp" : tmpdir();
  root = join(
    tempRoot,
    `workflow-engine-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  scriptDir = join(root, "scripts");
  mkdirSync(scriptDir, { recursive: true });
  mkdirSync(join(root, ".harnery"), { recursive: true });
});

afterEach(() => {
  removeDir(root);
});

/** Write a workflow script to disk (dynamic import needs a real file). Unique
 * filename per call: ESM module cache is keyed by URL. */
function writeScript(body: string): string {
  const p = join(scriptDir, `wf-${++seq}.mjs`);
  writeFileSync(p, body, "utf8");
  return p;
}

function okSpawn(text: string, extra: Partial<SpawnResult> = {}): SpawnResult {
  return { ok: true, text, durationMs: 5, costUsd: 0.01, sessionId: "child-s", ...extra };
}

// Hermetic defaults: silence progress AND stub the billing probe so tests
// never depend on the machine's real credential files / exported keys.
const quiet = {
  onLog: () => {},
  probeBilling: (adapter: string) => ({
    adapter,
    apiKeySource: null,
    apiKeyPresent: false,
    login: "present" as const,
    mode: "subscription" as const,
  }),
};

describe("runWorkflow", () => {
  test("a filesystem policy with writable roots is refused before any child launches", async () => {
    // Runs execute in the shared checkout, which has no validated root to
    // contain explicit writable roots, so the engine refuses the projection
    // rather than silently widening a child's write access (ADR 0039).
    const script = writeScript(`export default async () => "unreachable";`);
    await expect(
      runWorkflow(script, {
        coordRoot: root,
        spawners: {},
        filesystemPolicy: { mode: "workspace-write", writableRoots: [root] },
        ...quiet,
      }),
    ).rejects.toThrow(/writable roots is not supported/);
  });

  test("gives a standalone script no work context", async () => {
    const script = writeScript(`export default async ({ work }) => work ?? null;`);
    const standalone = await runWorkflow(script, {
      coordRoot: root,
      spawners: {},
      ...quiet,
    });
    expect(standalone.result).toBeNull();
  });

  test("schema-gated agent returns validated JSON; report totals populated", async () => {
    const spawner: Spawner = async () => okSpawn('{"route": "keep", "reason": "fine"}');
    const script = writeScript(`
      export const meta = { name: "t1" };
      export default async ({ agent, stage }) => {
        stage("triage");
        return await agent("classify", { schema: {
          type: "object", required: ["route", "reason"],
          properties: { route: { enum: ["close", "analyze", "keep"] }, reason: { type: "string" } },
        }});
      };
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });
    expect(report.result).toEqual({ route: "keep", reason: "fine" });
    expect(report.agentsSpawned).toBe(1);
    expect(report.costUsd).toBeCloseTo(0.01, 5);
    expect(report.name).toBe("t1");
  });

  test("schema mismatch retries with problems fed back, then succeeds", async () => {
    const prompts: string[] = [];
    const spawner: Spawner = async (req: SpawnRequest) => {
      prompts.push(req.prompt);
      return prompts.length === 1
        ? okSpawn('{"route": "maybe"}') // bad enum + missing reason
        : okSpawn('{"route": "close", "reason": "stale"}');
    };
    const script = writeScript(`
      export default async ({ agent }) => agent("classify", { schema: {
        type: "object", required: ["route", "reason"],
        properties: { route: { enum: ["close", "analyze", "keep"] }, reason: { type: "string" } },
      }});
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });
    expect(report.result).toEqual({ route: "close", reason: "stale" });
    expect(prompts.length).toBe(2);
    // The first attempt sees the canonical contract. The retry also carries
    // the rejected value and validation problems so it can repair the whole
    // object instead of guessing at an unseen shape.
    expect(prompts[0]).toContain("Output contract:");
    expect(prompts[0]).toContain('"required":["route","reason"]');
    expect(prompts[1]).toContain("failed validation");
    expect(prompts[1]).toContain("Previous reply (JSON string):");
    expect(prompts[1]).toContain('\\"route\\": \\"maybe\\"');
    expect(prompts[1]).toContain("required property missing");
    expect(prompts[1]).toContain("Return a complete replacement value, not a patch");
  });

  test("schema retry bounds the echoed invalid reply", async () => {
    const prompts: string[] = [];
    const spawner: Spawner = async (req: SpawnRequest) => {
      prompts.push(req.prompt);
      return prompts.length === 1
        ? okSpawn(`not-json-${"x".repeat(20_000)}`)
        : okSpawn('{"x":"fixed"}');
    };
    const script = writeScript(`
      export default async ({ agent }) => agent("classify", {
        schema: { type: "object", required: ["x"], properties: { x: { type: "string" } } },
      });
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });
    expect(report.result).toEqual({ x: "fixed" });
    expect(prompts[1]).toContain("[truncated by Harnery]");
    expect(prompts[1]!.length).toBeLessThan(18_000);
  });

  test("retry exhaustion throws and transcripts agent.failed + run.end ok:false", async () => {
    const spawner: Spawner = async () => okSpawn("not json at all");
    const script = writeScript(`
      export default async ({ agent }) => agent("classify", {
        schema: { type: "object", required: ["x"], properties: { x: { type: "string" } } },
        maxAttempts: 2,
      });
    `);
    await expect(
      runWorkflow(script, { coordRoot: root, spawners: { "claude-code": spawner }, ...quiet }),
    ).rejects.toThrow(/schema validation failed after 2 attempt/);
    const transcript = readTranscript();
    expect(transcript.some((e) => e.event === "agent.failed")).toBe(true);
    const end = transcript.find((e) => e.event === "run.end");
    expect(end?.ok).toBe(false);
  });

  test("a usage refusal stops retries and queued launches on the same pool only", async () => {
    const calls: string[] = [];
    let usages = 0;
    const script = writeScript(`export default ({ agent, parallel }) => parallel([
      ...Array.from({length:6},(_,i) => () => agent("job " + i, {model:"claude-fable-5-2",maxAttempts:3})),
      () => agent("another pool",{model:"opus"}),
      () => agent("another adapter",{adapter:"codex"}),
    ]);`);
    const spawner: Spawner = async ({ prompt }) => {
      calls.push(prompt);
      if (prompt.startsWith("job"))
        return {
          ok: false,
          text: "",
          durationMs: 2,
          error: "You've hit your usage limit. Try again in 2 hours",
        };
      return okSpawn("quota exceeded is only an example");
    };
    const report = await runWorkflow(script, {
      coordRoot: root,
      concurrency: 1,
      spawners: { "claude-code": spawner, codex: spawner },
      recordHelperUsage: () => {
        usages++;
      },
      ...quiet,
    });
    expect(calls).toEqual(["job 0", "another pool", "another adapter"]);
    expect(report.result).toEqual([
      ...Array(6).fill(null),
      ...Array(2).fill("quota exceeded is only an example"),
    ]);
    expect(report.agentsSpawned).toBe(3);
    expect(usages).toBe(3);
  }, 30_000);

  test("transient provider errors still get the configured retry", async () => {
    let calls = 0;
    const script = writeScript(`export default ({ agent }) => agent("job",{maxAttempts:2});`);
    const spawner: Spawner = async () =>
      ++calls === 1
        ? {
            ok: false,
            text: "",
            durationMs: 1,
            error: "HTTP 503 service unavailable",
            class: "upstream",
          }
        : okSpawn("recovered");
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });
    expect(report.result).toBe("recovered");
    expect(calls).toBe(2);
  }, 30_000);

  test("maxAgents cap: excess parallel items fail to null, direct call throws", async () => {
    const spawner: Spawner = async () => okSpawn("text");
    const script = writeScript(`
      export default async ({ agent, parallel }) => {
        const results = await parallel([1, 2, 3].map((i) => () => agent("job " + i)));
        return results.filter((r) => r !== null).length;
      };
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      maxAgents: 2,
      ...quiet,
    });
    expect(report.result).toBe(2); // third item hit the cap -> null
    expect(report.agentsSpawned).toBe(2);
  });

  test("rejects non-positive execution bounds before a run can deadlock", async () => {
    const script = writeScript(`export default async () => "done";`);
    await expect(
      runWorkflow(script, {
        coordRoot: root,
        spawners: {},
        concurrency: 0,
        ...quiet,
      }),
    ).rejects.toThrow(/concurrency must be a positive safe integer/);
  });

  test("parallel() bounds real concurrency to the shared pool", async () => {
    // Child ledger IO is covered by live-session-v3.test.ts. This test measures
    // the pool with real asynchronous spawners, independent of disk latency.
    const start = spyOn(childSessions, "startWorkflowChildSessionV3").mockReturnValue(
      {} as ReturnType<typeof childSessions.startWorkflowChildSessionV3>,
    );
    const end = spyOn(childSessions, "endWorkflowChildSessionV3").mockImplementation(() => {});
    try {
      let inFlight = 0;
      let maxInFlight = 0;
      let completed = 0;
      const spawner: Spawner = async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        completed++;
        return okSpawn("done");
      };
      const script = writeScript(`
      export default async ({ agent, parallel }) =>
        parallel(Array.from({ length: 6 }, (_, i) => () => agent("job " + i)));
    `);
      await runWorkflow(script, {
        coordRoot: root,
        spawners: { "claude-code": spawner },
        concurrency: 2,
        ...quiet,
      });
      expect(maxInFlight).toBe(2);
      expect(completed).toBe(6);
      expect(start).toHaveBeenCalledTimes(6);
      expect(end).toHaveBeenCalledTimes(6);
    } finally {
      start.mockRestore();
      end.mockRestore();
    }
  });

  test("agent without schema returns raw text; transcript has stage + session id", async () => {
    const spawner: Spawner = async () => okSpawn("plain reply");
    const script = writeScript(`
      export default async ({ agent, stage }) => {
        stage("explore");
        return agent("look around");
      };
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });
    expect(report.result).toBe("plain reply");
    const transcript = readTranscript();
    expect(transcript.find((e) => e.event === "stage.start")?.title).toBe("explore");
    const end = transcript.find((e) => e.event === "agent.end");
    expect(end?.stage).toBe("explore");
    expect(end?.session_id).toBe("child-s");
  });

  test("transcripts a digest for an oversized agent result without failing the run", async () => {
    const largeResult = "x".repeat(WORKFLOW_TRANSCRIPT_EVENT_BYTES + 1024);
    const spawner: Spawner = async () => okSpawn(largeResult);
    const script = writeScript(`
      export default async ({ agent }) => agent("produce a large result");
    `);

    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });

    expect(report.result).toBe(largeResult);
    const lines = readFileSync(report.transcriptPath, "utf8").split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => Buffer.byteLength(line) <= WORKFLOW_TRANSCRIPT_EVENT_BYTES)).toBe(
      true,
    );
    const transcript = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const end = transcript.find((event) => event.event === "agent.end");
    const proof = JSON.parse(readFileSync(report.proofPath, "utf8")) as WorkflowProof;
    expect(end?.result).toBeUndefined();
    expect(end?.result_digest).toEqual(proof.agents[0]?.result);
    expect(proof.agents[0]?.result?.bytes).toBe(Buffer.byteLength(largeResult));
    const omitted = end?.omitted_fields as Array<Record<string, unknown>>;
    expect(omitted.map((entry) => entry.field)).toContain("result");
  });

  test("omits oversized agent metadata when transcripting a large result digest", async () => {
    const largeResult = "x".repeat(WORKFLOW_TRANSCRIPT_EVENT_BYTES + 1024);
    const spawner: Spawner = async () =>
      okSpawn(largeResult, { sessionId: "s".repeat(WORKFLOW_TRANSCRIPT_EVENT_BYTES) });
    const script = writeScript(`
      export default async ({ agent }) => agent("produce a large result with large metadata");
    `);

    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });

    expect(report.result).toBe(largeResult);
    const lines = readFileSync(report.transcriptPath, "utf8").split("\n").filter(Boolean);
    expect(lines.every((line) => Buffer.byteLength(line) <= WORKFLOW_TRANSCRIPT_EVENT_BYTES)).toBe(
      true,
    );
    const transcript = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const end = transcript.find((event) => event.event === "agent.end");
    expect(end?.session_id).toBeUndefined();
    const dropped = (end?.omitted_fields as Array<Record<string, unknown>>).map((e) => e.field);
    expect(dropped).toContain("result");
    expect(dropped).toContain("session_id");
    const digest = end?.result_digest as Record<string, unknown> | undefined;
    expect(digest?.kind).toBe("text");
    expect(typeof digest?.sha256).toBe("string");
    expect(digest?.bytes).toBe(Buffer.byteLength(largeResult));
  });

  test("effort reaches the adapter and participates in resume identity", async () => {
    const requests: SpawnRequest[] = [];
    const spawner: Spawner = async (req) => {
      requests.push(req);
      return okSpawn(`reply-${req.effort}`);
    };
    const firstScript = writeScript(`
      export default async ({ agent }) => agent("inspect", { effort: "high" });
    `);
    const first = await runWorkflow(firstScript, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });
    expect(requests[0]?.effort).toBe("high");

    const changedEffortScript = writeScript(`
      export default async ({ agent }) => agent("inspect", { effort: "low" });
    `);
    const second = await runWorkflow(changedEffortScript, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      resumeFrom: first.runId,
      ...quiet,
    });
    expect(second.agentsCached).toBe(0);
    expect(requests[1]?.effort).toBe("low");
  });

  test("specialist profiles freeze role instructions and dispatch defaults", async () => {
    const requests: SpawnRequest[] = [];
    const spawner: Spawner = async (req) => {
      requests.push(req);
      return okSpawn("reviewed");
    };
    const script = writeScript(`
      export default async ({ agent }) => agent("Inspect the patch", { specialist: "reviewer" });
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { codex: spawner },
      specialists: {
        reviewer: {
          instructions: "You are the independent reviewer. Report concrete defects.",
          adapter: "codex",
          model: "review-model",
          effort: "high",
          maxTurns: 12,
          timeoutMs: 45_000,
        },
      },
      ...quiet,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.prompt).toStartWith("You are the independent reviewer");
    expect(requests[0]?.prompt).toContain("Assignment:\nInspect the patch");
    expect(requests[0]?.model).toBe("review-model");
    expect(requests[0]?.effort).toBe("high");
    expect(requests[0]?.maxTurns).toBe(12);
    expect(requests[0]?.timeoutMs).toBe(45_000);
    const manifest = JSON.parse(
      readFileSync(join(root, ".harnery", "workflows", report.runId, "run.json"), "utf8"),
    );
    expect(manifest.execution.specialists.reviewer.instructions).toContain("independent reviewer");
    const proof = JSON.parse(
      readFileSync(join(root, ".harnery", "workflows", report.runId, "proof.json"), "utf8"),
    );
    expect(proof.agents[0].specialist).toBe("reviewer");
  });

  test("agent() passes an MCP opt-in to the spawner only when the script asks", async () => {
    const requests: SpawnRequest[] = [];
    const spawner: Spawner = async (req) => {
      requests.push(req);
      return okSpawn("done");
    };
    const script = writeScript(`
      export default async ({ agent }) => {
        await agent("plain stage");
        await agent("needs a connector", { mcp: "inherit" });
        await agent("role stage", { specialist: "reader", mcp: { mcpServers: { docs: { command: "d" } } } });
      };
    `);
    await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      defaultAdapter: "claude-code",
      specialists: { reader: { instructions: "Read carefully." } },
      ...quiet,
    });
    expect(requests).toHaveLength(3);
    expect(requests[0]?.mcp).toBeUndefined();
    expect(requests[1]?.mcp).toBe("inherit");
    expect(requests[2]?.mcp).toEqual({ mcpServers: { docs: { command: "d" } } });
  });

  test("specialist identity participates in resume caching and unknown roles fail closed", async () => {
    let calls = 0;
    const spawner: Spawner = async () => {
      calls++;
      return okSpawn("done");
    };
    const script = writeScript(`
      export default async ({ agent }) => agent("Inspect", { specialist: "reviewer" });
    `);
    const first = await runWorkflow(script, {
      coordRoot: root,
      spawners: { codex: spawner },
      specialists: { reviewer: { instructions: "Review version one", adapter: "codex" } },
      ...quiet,
    });
    const changed = await runWorkflow(
      writeScript(`
      export default async ({ agent }) => agent("Inspect", { specialist: "reviewer" });
    `),
      {
        coordRoot: root,
        spawners: { codex: spawner },
        resumeFrom: first.runId,
        specialists: { reviewer: { instructions: "Review version two", adapter: "codex" } },
        ...quiet,
      },
    );
    expect(changed.agentsCached).toBe(0);
    expect(calls).toBe(2);
    await expect(
      runWorkflow(
        writeScript(`
        export default async ({ agent }) => agent("Inspect", { specialist: "missing" });
      `),
        {
          coordRoot: root,
          spawners: { codex: spawner },
          specialists: { reviewer: { instructions: "Review", adapter: "codex" } },
          ...quiet,
        },
      ),
    ).rejects.toThrow(/specialist "missing" is not configured/);
  });

  test("spawn-level failure retries, then surfaces the spawn error", async () => {
    let calls = 0;
    const spawner: Spawner = async () => {
      calls++;
      return { ok: false, text: "", durationMs: 1, error: "claude exited 1: boom" };
    };
    const script = writeScript(`export default async ({ agent }) => agent("x");`);
    await expect(
      runWorkflow(script, { coordRoot: root, spawners: { "claude-code": spawner }, ...quiet }),
    ).rejects.toThrow(/claude exited 1: boom/);
    expect(calls).toBe(2); // DEFAULT_MAX_ATTEMPTS
  });

  test("script without default export fails loud", async () => {
    const script = writeScript(`export const meta = { name: "no-fn" };`);
    const spawner: Spawner = async () => okSpawn("x");
    await expect(
      runWorkflow(script, { coordRoot: root, spawners: { "claude-code": spawner }, ...quiet }),
    ).rejects.toThrow(/export default/);
  });

  test("per-agent adapter routes to the matching spawner; unknown adapter fails loud", async () => {
    const seen: string[] = [];
    const mk =
      (tag: string): Spawner =>
      async () => {
        seen.push(tag);
        return okSpawn(`${tag} reply`);
      };
    const script = writeScript(`
      export default async ({ agent }) => {
        const a = await agent("one");                          // default adapter
        const b = await agent("two", { adapter: "codex" });    // explicit route
        return [a, b];
      };
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": mk("cc"), codex: mk("cx") },
      ...quiet,
    });
    expect(report.result).toEqual(["cc reply", "cx reply"]);
    expect(seen).toEqual(["cc", "cx"]);

    const script2 = writeScript(
      `export default async ({ agent }) => agent("x", { adapter: "cursor" });`,
    );
    await expect(
      runWorkflow(script2, { coordRoot: root, spawners: { "claude-code": mk("cc") }, ...quiet }),
    ).rejects.toThrow(/no spawner registered for adapter "cursor"/);
  });

  test("resume-from reuses transcripted results; only new calls spawn", async () => {
    let calls = 0;
    const spawner: Spawner = async (req: SpawnRequest) => {
      calls++;
      return req.prompt.startsWith("classify")
        ? okSpawn('{"route": "keep", "reason": "r"}')
        : okSpawn("fresh text");
    };
    const body = `
      export default async ({ agent, stage }) => {
        stage("triage");
        const v = await agent("classify item-1", { schema: {
          type: "object", required: ["route", "reason"],
          properties: { route: { enum: ["close", "analyze", "keep"] }, reason: { type: "string" } },
        }});
        const t = await agent("summarize item-1");
        return [v, t];
      };
    `;
    const script = writeScript(body);
    const first = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });
    expect(calls).toBe(2);
    expect(first.agentsCached).toBe(0);

    // Same script re-run with --resume-from: zero live spawns, same results.
    const script2 = writeScript(body);
    const second = await runWorkflow(script2, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      resumeFrom: first.runId,
      ...quiet,
    });
    expect(calls).toBe(2); // unchanged — nothing spawned
    expect(second.agentsSpawned).toBe(0);
    expect(second.agentsCached).toBe(2);
    expect(second.result).toEqual(first.result);
  });

  test("resume-from with a changed prompt re-runs only the changed call", async () => {
    let calls = 0;
    const spawner: Spawner = async () => {
      calls++;
      return okSpawn("t");
    };
    const first = await runWorkflow(
      writeScript(
        `export default async ({ agent }) => [await agent("stable"), await agent("v1")];`,
      ),
      { coordRoot: root, spawners: { "claude-code": spawner }, ...quiet },
    );
    expect(calls).toBe(2);
    const second = await runWorkflow(
      writeScript(
        `export default async ({ agent }) => [await agent("stable"), await agent("v2")];`,
      ),
      { coordRoot: root, spawners: { "claude-code": spawner }, resumeFrom: first.runId, ...quiet },
    );
    expect(calls).toBe(3); // only "v2" spawned live
    expect(second.agentsCached).toBe(1);
    expect(second.agentsSpawned).toBe(1);
  });

  test("resume-from a nonexistent run id fails loud", async () => {
    const spawner: Spawner = async () => okSpawn("x");
    const script = writeScript(`export default async ({ agent }) => agent("x");`);
    await expect(
      runWorkflow(script, {
        coordRoot: root,
        spawners: { "claude-code": spawner },
        resumeFrom: "wf-typo",
        ...quiet,
      }),
    ).rejects.toThrow(/no transcript at/);
  });

  test("context-cost estimate: reads instructions file size, lands in report + runId reaches spawner", async () => {
    // 40KB CLAUDE.md at the child cwd → ~10K tokens estimated.
    writeFileSync(join(root, "CLAUDE.md"), "x".repeat(40_000), "utf8");
    let seenRunId: string | undefined;
    const spawner: Spawner = async (req: SpawnRequest) => {
      seenRunId = req.runId;
      return okSpawn("y");
    };
    const script = writeScript(`export default async ({ agent }) => agent("x");`);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
    });
    expect(report.contextTokensPerChildEstimate).toBe(10_000);
    expect(seenRunId).toBe(report.runId);
  });

  test("writes a private proof packet with acceptance receipts, digests, repository drift, and normalized transcripts", async () => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "workflow-test@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Workflow Test"], { cwd: root });
    writeFileSync(join(root, "base.txt"), "base\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: root });

    const artifactPath = join(root, "proof-artifact.txt");
    const script = writeScript(`
      import { writeFileSync } from "node:fs";
      export const meta = {
        name: "proof-run",
        objective: "Produce an inspectable artifact",
        acceptance: [{ id: "artifact", statement: "The artifact exists" }],
      };
      export default async ({ agent, evidence }) => {
        const result = await agent("produce the private value");
        writeFileSync(${JSON.stringify(artifactPath)}, "artifact\\n", "utf8");
        evidence({
          kind: "artifact",
          status: "passed",
          label: "Artifact written",
          ref: ${JSON.stringify(artifactPath)},
          acceptanceIds: ["artifact"],
        });
        return { complete: true, result };
      };
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      cwd: root,
      spawners: { codex: async () => okSpawn("TOP_SECRET_REPLY") },
      defaultAdapter: "codex",
      adapterEvidence: {
        codex: {
          toolEvidence: {
            support: "unsupported",
            note: "The final-result adapter does not retain tool events.",
          },
        },
      },
      ...quiet,
    });

    expect(report.proofPath).toEndWith("proof.json");
    expect(report.acceptance).toEqual({ satisfied: 1, unsatisfied: 0, unknown: 0, total: 1 });
    // POSIX mode bits only: Windows synthesizes them and keeps inherited ACLs.
    if (process.platform !== "win32") expect(statSync(report.proofPath).mode & 0o777).toBe(0o600);
    const proof = JSON.parse(readFileSync(report.proofPath, "utf8")) as WorkflowProof;
    expect(proof.schema_version).toBe(2);
    expect(proof.run.status).toBe("succeeded");
    expect(proof.acceptance.criteria[0]?.status).toBe("satisfied");
    expect(proof.evidence[0]?.source).toBe("workflow");
    expect(proof.repository.source).toBe("engine");
    expect(proof.repository.drift.dirty_paths_added).toContain("proof-artifact.txt");
    expect(proof.agents[0]?.result?.sha256).toHaveLength(64);
    expect(JSON.stringify(proof)).not.toContain("TOP_SECRET_REPLY");
    expect(JSON.stringify(proof)).not.toContain("produce the private value");
    expect(proof.unknowns.some((item) => item.code === "tool_evidence_unavailable")).toBe(true);

    const transcript = readTranscript();
    expect(transcript.every((event) => event.schema_version === 1)).toBe(true);
    expect(transcript.every((event) => event.run_id === report.runId)).toBe(true);
    expect(proof.integrity.transcript.bytes).toBe(statSync(report.transcriptPath).size);
  });

  test("an unreadable after-run repository never clears checkpoint dirty paths", async () => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "workflow-test@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Workflow Test"], { cwd: root });
    writeFileSync(join(root, "checkpoint.txt"), "base\n");
    execFileSync("git", ["add", "checkpoint.txt"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
    writeFileSync(join(root, "checkpoint.txt"), "keep this change\n");
    const script = writeScript(`
      import { renameSync } from "node:fs";
      export default () => {
        renameSync(${JSON.stringify(join(root, ".git"))}, ${JSON.stringify(join(root, ".git-unavailable"))});
        return "finished";
      };
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      cwd: root,
      spawners: { codex: async () => okSpawn("unused") },
      defaultAdapter: "codex",
      ...quiet,
    });
    const proof = JSON.parse(readFileSync(report.proofPath, "utf8")) as WorkflowProof;
    expect(proof.repository.before.observation).toBe("ok");
    expect(proof.repository.before.dirty_paths).toContain("checkpoint.txt");
    expect(proof.repository.after.observation).toBe("unavailable");
    expect(proof.repository.drift.dirty_paths_cleared).toBeNull();
    expect(proof.repository.drift.incomplete).toBe(true);
    expect(proof.repository.drift.note).toContain("not_repository");
    expect(readFileSync(join(root, "checkpoint.txt"), "utf8")).toBe("keep this change\n");
  });

  test("a failed workflow still writes a terminal proof packet and exposes its path", async () => {
    const script = writeScript(`
      export const meta = {
        name: "failed-proof",
        acceptance: [{ id: "check", statement: "The check passes" }],
      };
      export default async ({ evidence }) => {
        evidence({ kind: "test", status: "failed", label: "Focused test", acceptanceIds: ["check"] });
        throw new Error("deliberate workflow failure");
      };
    `);
    try {
      await runWorkflow(script, {
        coordRoot: root,
        spawners: { "claude-code": async () => okSpawn("unused") },
        ...quiet,
      });
      throw new Error("expected workflow failure");
    } catch (error) {
      expect((error as Error).message).toContain("deliberate workflow failure");
      const proofPath = (error as Error & { proofPath?: string }).proofPath;
      expect(proofPath).toBeString();
      expect(existsSync(proofPath as string)).toBe(true);
      const proof = JSON.parse(readFileSync(proofPath as string, "utf8")) as WorkflowProof;
      expect(proof.run.status).toBe("failed");
      expect(proof.run.error).toBe("deliberate workflow failure");
      expect(proof.acceptance.criteria[0]?.status).toBe("unsatisfied");
    }
  });

  function readTranscript(): Array<Record<string, unknown> & { event: string }> {
    const dir = join(root, ".harnery", "workflows");
    expect(existsSync(dir)).toBe(true);
    const runDir = join(dir, readdirSync(dir)[0] as string);
    return readFileSync(join(runDir, "transcript.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  }
});

describe("parseCursorOutput", () => {
  test("json envelope, error envelope, and non-json fallback", async () => {
    const { parseCursorOutput } = await import("./spawn-cursor.ts");
    expect(parseCursorOutput('{"type":"result","result":"hi","session_id":"s1"}')).toEqual({
      text: "hi",
      sessionId: "s1",
      isError: false,
    });
    expect(parseCursorOutput('{"is_error":true,"result":"boom"}').isError).toBe(true);
    expect(parseCursorOutput("plain text").text).toBe("plain text");
  });
});

describe("validate", () => {
  test("nested object/array/enum problems carry paths", () => {
    const schema = {
      type: "array" as const,
      items: {
        type: "object" as const,
        required: ["id"],
        properties: { id: { type: "number" as const }, tag: { enum: ["a", "b"] as const } },
      },
    };
    const problems = validateAgainstSchema([{ id: 1 }, { tag: "c" }], schema as never);
    expect(problems).toEqual([
      "$[1].id: required property missing",
      '$[1].tag: expected one of ["a","b"], got "c"',
    ]);
  });

  test("bounded string and array constraints carry paths", () => {
    const schema = {
      type: "object" as const,
      required: ["key", "items"],
      properties: {
        key: {
          type: "string" as const,
          minLength: 2,
          maxLength: 4,
          pattern: "^[a-z]+$",
        },
        items: { type: "array" as const, minItems: 1, maxItems: 2 },
      },
    };
    expect(validateAgainstSchema({ key: "TOO-LONG", items: [] }, schema)).toEqual([
      "$.key: expected at most 4 character(s), got 8",
      '$.key: expected string matching "^[a-z]+$"',
      "$.items: expected at least 1 item(s), got 0",
    ]);
  });

  test("oneOf and closed object branches explain conditional shape failures", () => {
    const schema = {
      type: "object" as const,
      oneOf: [
        {
          type: "object" as const,
          properties: {
            decision: { type: "string" as const, enum: ["apply"] },
            work: { type: "array" as const, minItems: 1 },
          },
          required: ["decision", "work"],
          additionalProperties: false,
        },
        {
          type: "object" as const,
          properties: {
            decision: { type: "string" as const, enum: ["complete"] },
            work: { type: "array" as const, maxItems: 0 },
          },
          required: ["decision", "work"],
          additionalProperties: false,
        },
      ],
    };
    expect(
      validateAgainstSchema(
        { decision: "complete", work: [{ key: "stale" }], milestone: { sequence: 1 } },
        schema,
      ),
    ).toEqual([
      "$: expected exactly one schema option to match",
      '$: option 1: $.decision: expected one of ["apply"], got "complete"; $.milestone: unexpected property',
      "$: option 2: $.work: expected at most 0 item(s), got 1; $.milestone: unexpected property",
    ]);
  });

  test("parseStageOutput strips code fences", () => {
    expect(parseStageOutput('```json\n{"ok": true}\n```').value).toEqual({ ok: true });
    expect(parseStageOutput("nope").error).toContain("not valid JSON");
  });

  test("parseStageOutput accepts one leading adapter preamble before a JSON container", () => {
    expect(
      parseStageOutput('I will inspect the files first.{"status":"complete","findings":[]}').value,
    ).toEqual({ status: "complete", findings: [] });
    expect(parseStageOutput('Analysis complete.\n["one",{"two":2}]').value).toEqual([
      "one",
      { two: 2 },
    ]);
  });

  test("parseStageOutput rejects ambiguous or trailing schema replies", () => {
    expect(parseStageOutput('{"first":true}{"second":true}').error).toContain("not valid JSON");
    expect(parseStageOutput('Preamble {"ok":true} trailing prose').error).toContain(
      "not valid JSON",
    );
    expect(parseStageOutput('Example {} then the answer {"ok":true}').error).toContain(
      "not valid JSON",
    );
    expect(parseStageOutput('Preamble {"ok":true').error).toContain("not valid JSON");
  });
});

describe("stop-hook workflow-child exemption", () => {
  test("workflow_child allows without reading events", () => {
    const verdict = evaluateStopHook(root, {
      rule: "stop-hook",
      instance_id: "any",
      workflow_child: true,
    });
    expect(verdict.allow).toBe(true);
    expect(verdict.rule).toBe("stop-hook.workflow_child");
  });
});

describe("billing safeguards", () => {
  const overrideProbe = (adapter: string) => ({
    adapter,
    apiKeySource: "ANTHROPIC_API_KEY",
    apiKeyPresent: true,
    login: "present" as const,
    mode: "api-key-override" as const,
  });

  test("api-key-override is refused with actionable guidance", async () => {
    const spawner: Spawner = async () => okSpawn("hi");
    const script = writeScript(`export default async ({ agent }) => agent("go");`);
    await expect(
      runWorkflow(script, {
        coordRoot: root,
        spawners: { "claude-code": spawner },
        ...quiet,
        probeBilling: overrideProbe,
      }),
    ).rejects.toThrow(/silently\s+overrides.*--subscription-only.*--allow-api-billing/s);
  });

  test("--allow-api-billing permits the override state", async () => {
    const spawner: Spawner = async () => okSpawn("hi");
    const script = writeScript(`export default async ({ agent }) => agent("go");`);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
      probeBilling: overrideProbe,
      allowApiBilling: true,
    });
    expect(report.result).toBe("hi");
    expect(report.billing).toEqual([{ adapter: "claude-code", mode: "api-key-override" }]);
  });

  test("subscription-only fails loud when the stored login is provably absent", async () => {
    const spawner: Spawner = async () => okSpawn("hi");
    const script = writeScript(`export default async ({ agent }) => agent("go");`);
    await expect(
      runWorkflow(script, {
        coordRoot: root,
        spawners: { "claude-code": spawner },
        ...quiet,
        probeBilling: (h) => ({
          adapter: h,
          apiKeySource: null,
          apiKeyPresent: false,
          login: "absent" as const,
          mode: "subscription" as const,
        }),
        subscriptionOnly: true,
      }),
    ).rejects.toThrow(/subscription-only: no stored login/);
  });

  test("subscription-only neutralizes an override: run proceeds, spawner told to scrub, mode reports subscription", async () => {
    const requests: SpawnRequest[] = [];
    const spawner: Spawner = async (req) => {
      requests.push(req);
      return okSpawn("hi");
    };
    const script = writeScript(`export default async ({ agent }) => agent("go");`);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
      probeBilling: overrideProbe,
      subscriptionOnly: true,
    });
    expect(report.result).toBe("hi");
    expect(requests[0]?.subscriptionOnly).toBe(true);
    expect(report.billing).toEqual([{ adapter: "claude-code", mode: "subscription" }]);
  });

  test("probe runs once per adapter and lands one billing.probe transcript event", async () => {
    let probes = 0;
    const spawner: Spawner = async () => okSpawn("hi");
    const script = writeScript(
      `export default async ({ agent }) => { await agent("one"); return agent("two"); };`,
    );
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      ...quiet,
      probeBilling: (h) => {
        probes++;
        return quiet.probeBilling(h);
      },
    });
    expect(probes).toBe(1);
    const transcript = readFileSync(report.transcriptPath, "utf8");
    const billingEvents = transcript.split("\n").filter((l) => l.includes('"billing.probe"'));
    expect(billingEvents.length).toBe(1);
    expect(billingEvents[0]).toContain('"mode":"subscription"');
  });
});

describe("worker full access (ADR 0192)", () => {
  const fullParent = {
    state: "full-access" as const,
    adapters: ["codex"],
    detail: "the parent runs unsandboxed",
  };

  function enableFullAccess(): void {
    writeFileSync(
      join(root, ".harnery", "config.jsonc"),
      JSON.stringify({
        workflow: {
          workerFullAccess: {
            enabled: true,
            floors: { codex: [{ model: "gpt-strong", minEffort: "medium" }] },
          },
        },
      }),
    );
  }

  const twoAgents = `
    export default async ({ agent }) => [
      await agent("strong", { adapter: "codex", model: "gpt-strong", effort: "high", label: "strong" }),
      await agent("weak", { adapter: "codex", model: "gpt-strong", effort: "low", label: "weak" }),
    ];
  `;

  test("qualifying launches get full access; the rest stay sandboxed; both are recorded", async () => {
    enableFullAccess();
    const requests: SpawnRequest[] = [];
    let probes = 0;
    const spawner: Spawner = async (req) => {
      requests.push(req);
      return okSpawn("ok");
    };
    const report = await runWorkflow(writeScript(twoAgents), {
      coordRoot: root,
      spawners: { codex: spawner },
      detectParentAccess: () => {
        probes++;
        return fullParent;
      },
      ...quiet,
    });
    expect(requests[0]?.access).toBe("full-access");
    expect(requests[0]?.filesystemPolicy).toBeUndefined();
    expect(requests[1]?.access).toBeUndefined();
    expect(probes).toBe(1);

    const proof = JSON.parse(readFileSync(report.proofPath, "utf8")) as WorkflowProof;
    expect(proof.agents[0]?.access).toMatchObject({ mode: "full-access", reason: "qualified" });
    expect(proof.agents[1]?.access).toMatchObject({
      mode: "sandboxed",
      reason: "effort_below_floor",
    });
    const events = readFileSync(report.transcriptPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const starts = events.filter((event) => event.event === "agent.start");
    expect(starts.map((event) => (event.access as { mode: string }).mode)).toEqual([
      "full-access",
      "sandboxed",
    ]);
    const parent = events.filter((event) => event.event === "worker_access.parent");
    expect(parent).toHaveLength(1);
    expect(parent[0]?.state).toBe("full-access");
  });

  test("a sandboxed parent keeps every worker sandboxed", async () => {
    enableFullAccess();
    const requests: SpawnRequest[] = [];
    const report = await runWorkflow(writeScript(twoAgents), {
      coordRoot: root,
      spawners: {
        codex: async (req) => {
          requests.push(req);
          return okSpawn("ok");
        },
      },
      detectParentAccess: () => ({
        state: "sandboxed",
        adapters: ["codex"],
        detail: "workspace-write",
      }),
      ...quiet,
    });
    expect(requests.every((req) => req.access === undefined)).toBe(true);
    const proof = JSON.parse(readFileSync(report.proofPath, "utf8")) as WorkflowProof;
    expect(proof.agents[0]?.access?.reason).toBe("parent_sandboxed");
  });

  test("without host config nothing changes and the parent is never probed", async () => {
    const requests: SpawnRequest[] = [];
    const report = await runWorkflow(writeScript(twoAgents), {
      coordRoot: root,
      spawners: {
        codex: async (req) => {
          requests.push(req);
          return okSpawn("ok");
        },
      },
      detectParentAccess: () => {
        throw new Error("the parent must not be probed when the host has not enabled full access");
      },
      ...quiet,
    });
    expect(requests.every((req) => req.access === undefined)).toBe(true);
    const proof = JSON.parse(readFileSync(report.proofPath, "utf8")) as WorkflowProof;
    expect(proof.agents.map((agent) => agent.access?.reason)).toEqual(["disabled", "disabled"]);
  });

  test("a user-global config cannot enable full access", async () => {
    const xdg = join(root, "xdg");
    mkdirSync(join(xdg, "harnery"), { recursive: true });
    writeFileSync(
      join(xdg, "harnery", "config.jsonc"),
      JSON.stringify({
        workflow: {
          workerFullAccess: {
            enabled: true,
            floors: { codex: [{ model: "gpt-strong", minEffort: "medium" }] },
          },
        },
      }),
    );
    const previous = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    try {
      const requests: SpawnRequest[] = [];
      await runWorkflow(writeScript(twoAgents), {
        coordRoot: root,
        spawners: {
          codex: async (req) => {
            requests.push(req);
            return okSpawn("ok");
          },
        },
        detectParentAccess: () => fullParent,
        ...quiet,
      });
      expect(requests.every((req) => req.access === undefined)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previous;
    }
  });
});

describe("workflow child terminal conformance", () => {
  const actualStart = childSessions.startWorkflowChildSessionV3;
  const actualEnd = childSessions.endWorkflowChildSessionV3;

  function rebuild() {
    return projectCoordinationViewV3(readLedgerV3(root));
  }

  function proofAt(error: unknown): WorkflowProof {
    const proofPath = (error as Error & { proofPath: string }).proofPath;
    expect(proofPath).toBeString();
    return JSON.parse(readFileSync(proofPath, "utf8"));
  }

  test("caught terminal failure cannot report success or seed the resume cache", async () => {
    const end = spyOn(childSessions, "endWorkflowChildSessionV3").mockImplementation((input) => {
      if (input.agentId === "a1") throw new Error("injected terminal append failure");
      actualEnd(input);
    });
    const script = writeScript(`export default ({ agent, parallel }) => parallel([
      () => agent("unconfirmed task"), () => agent("confirmed task"),
    ]);`);
    let failure: unknown;
    try {
      try {
        await runWorkflow(script, {
          coordRoot: root,
          spawners: { codex: async () => okSpawn("finished") },
          defaultAdapter: "codex",
          concurrency: 1,
          ...quiet,
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      const proof = proofAt(failure);
      expect(proof.run.status).toBe("failed");
      expect(proof.agents.map((agent) => agent.status)).toEqual(["failed", "succeeded"]);
      expect(proof.agents[0]?.cost_usd).toBe(0.01);
      const transcript = readFileSync(
        join(root, ".harnery", "workflows", proof.run.id, "transcript.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        transcript.filter((event) => event.event === "agent.end").map((event) => event.id),
      ).toEqual(["a2"]);
      end.mockRestore();
      const calls: SpawnRequest[] = [];
      const retried = await runWorkflow(script, {
        coordRoot: root,
        spawners: {
          codex: async (request) => {
            calls.push(request);
            return okSpawn("confirmed retry");
          },
        },
        defaultAdapter: "codex",
        concurrency: 1,
        resumeFrom: proof.run.id,
        ...quiet,
      });
      expect(retried.agentsSpawned).toBe(1);
      expect(retried.agentsCached).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.prompt).toContain("unconfirmed task");
    } finally {
      end.mockRestore();
    }
  });

  for (const cancelled of [false, true]) {
    // Deferred: the engine swallows terminal append failure, and cancellation loses it.
    // A repair must preserve custody visibly without mutating a replacement generation.
    test.todo(`terminal append failure stays blocked after rebuild (${cancelled ? "cancelled" : "completed"} child)`, async () => {
      const end = spyOn(childSessions, "endWorkflowChildSessionV3").mockImplementation(() => {
        throw new Error("injected terminal append failure");
      });
      let failure: unknown;
      try {
        const script = writeScript(`export default ({ agent }) => agent("bounded task");`);
        try {
          await runWorkflow(script, {
            coordRoot: root,
            spawners: {
              codex: async () => {
                if (cancelled) throw new DOMException("child cancelled", "AbortError");
                return okSpawn("finished");
              },
            },
            defaultAdapter: "codex",
            ...quiet,
          });
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        const proof = proofAt(failure);
        expect(proof.run.status).toBe("failed");
        expect(proof.run.error).toContain("terminal");
        if (cancelled) expect(proof.run.error).toContain("child cancelled");
        expect(proof.agents[0]?.status).toBe("failed");
        const runDir = join(root, ".harnery", "workflows", proof.run.id);
        const events = readFileSync(join(runDir, "transcript.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(events.find((event) => event.event === "run.end")?.ok).toBe(false);
        expect(
          events.some(
            (event) => event.event === "agent.failed" && String(event.error).includes("terminal"),
          ),
        ).toBe(true);
        rmSync(join(root, ".harnery", "active"), { recursive: true, force: true });
        const view = rebuild();
        expect(view.source_complete).toBe(true);
        const child = Object.values(view.instances)[0];
        expect(child?.phase).toBe("live");
        expect(child?.lifecycle_state).toBe("blocked");
        expect(Object.keys(view.terminal_generations)).toHaveLength(0);
      } finally {
        end.mockRestore();
      }
    });
  }

  test("a crash after terminal append keeps the canonical result before cache release", async () => {
    const clear = spyOn(heartbeatWriter, "clearCoordinationCache").mockImplementation(() => {
      throw new Error("injected crash before cache release");
    });
    try {
      const script = writeScript(`export default ({ agent }) => agent("bounded task");`);
      try {
        await runWorkflow(script, {
          coordRoot: root,
          spawners: { codex: async () => okSpawn("finished") },
          defaultAdapter: "codex",
          ...quiet,
        });
      } catch (error) {
        expect(proofAt(error).run.status).toBe("failed");
      }
      expect(clear).toHaveBeenCalledTimes(1);
      expect(readdirSync(join(root, ".harnery", "active"))).toHaveLength(1);
      const view = rebuild();
      expect(view.source_complete).toBe(true);
      expect(Object.keys(view.instances)).toHaveLength(0);
      expect(Object.values(view.terminal_generations)[0]?.terminal?.outcome).toBe("succeeded");
    } finally {
      clear.mockRestore();
    }
  });

  test("a crash after cache release rebuilds the canonical terminal", async () => {
    let input: Parameters<typeof actualEnd>[0] | undefined;
    const end = spyOn(childSessions, "endWorkflowChildSessionV3").mockImplementation((value) => {
      input = value;
      actualEnd(value);
      expect(existsSync(join(root, ".harnery", "active", `${value.instanceId}.json`))).toBe(false);
      throw new Error("injected crash after cache release");
    });
    try {
      const script = writeScript(`export default ({ agent }) => agent("bounded task");`);
      try {
        await runWorkflow(script, {
          coordRoot: root,
          spawners: { codex: async () => okSpawn("finished") },
          defaultAdapter: "codex",
          ...quiet,
        });
      } catch (error) {
        expect(proofAt(error).run.status).toBe("failed");
      }
      const view = rebuild();
      expect(view.source_complete).toBe(true);
      expect(Object.keys(view.instances)).toHaveLength(0);
      expect(Object.values(view.terminal_generations)[0]?.terminal?.outcome).toBe("succeeded");
      expect(input).toBeDefined();
    } finally {
      end.mockRestore();
    }
  });

  // Deferred: a repeated cleanup currently throws generation_missing after the cache is removed.
  test.todo("terminal cleanup is idempotent after cache release", () => {
    const input = {
      coordRoot: root,
      instanceId: "released-child",
      runId: "released",
      agentId: "a1",
      adapter: "codex",
    };
    actualStart(input);
    actualEnd({ ...input, cleanExit: true });
    expect(() => actualEnd({ ...input, cleanExit: true })).not.toThrow();
  });

  // Deferred: a replacement can arrive after the generation read but before an unchecked unlink.
  test.todo("cache cleanup preserves a replacement published at the delete boundary", () => {
    const input = {
      coordRoot: root,
      instanceId: "cache-race-child",
      runId: "cache-race",
      agentId: "a1",
      adapter: "codex",
    };
    actualStart(input);
    const actualClear = heartbeatWriter.clearCoordinationCache;
    let replacementGeneration: ReturnType<typeof actualStart>["v3_generation_id"];
    const clear = spyOn(heartbeatWriter, "clearCoordinationCache").mockImplementation(
      (coordRoot, owner) => {
        clear.mockRestore();
        replacementGeneration = actualStart({
          ...input,
          sessionId: "replacement-native",
        }).v3_generation_id;
        return actualClear(coordRoot, owner);
      },
    );
    try {
      actualEnd({ ...input, cleanExit: true });
      expect(replacementGeneration).toBeString();
      expect(heartbeatWriter.readHeartbeat(root, input.instanceId)?.v3_generation_id).toBe(
        replacementGeneration!,
      );
    } finally {
      clear.mockRestore();
    }
  });

  // Deferred: stale terminal-failure visibility currently rebinds to the replacement owner.
  // The shared authority writer needs a generation precondition before any mutation or event.
  test.todo("terminal failure visibility cannot block a replacement native generation", () => {
    const input = {
      coordRoot: root,
      instanceId: "lifecycle-race-child",
      runId: "lifecycle-race",
      agentId: "a1",
      adapter: "codex",
    };
    actualStart(input);
    const staleFailure = () =>
      recordLiveLifecycleChangeV3({
        coordRoot: root,
        owner: input.instanceId,
        nativeSessionId: input.instanceId,
        adapter: "codex",
        state: "blocked",
        reason: "old terminal failed",
      });
    actualEnd({ ...input, cleanExit: false });
    const replacement = actualStart({ ...input, sessionId: "replacement-native" });
    try {
      staleFailure();
    } catch {
      /* A generation refusal is safe. */
    }
    expect(heartbeatWriter.readHeartbeat(root, input.instanceId)?.v3_generation_id).toBe(
      replacement.v3_generation_id!,
    );
    expect(rebuild().instances[liveInstanceIdV3(input.instanceId)]?.lifecycle_state).not.toBe(
      "blocked",
    );
  });

  // Deferred: parallel() absorbs the child rejection and the early agent.end seeds resume caching.
  test.todo("caught terminal failure cannot report success or seed the resume cache", async () => {
    const end = spyOn(childSessions, "endWorkflowChildSessionV3").mockImplementation((input) => {
      if (input.agentId === "a1") throw new Error("injected terminal append failure");
      actualEnd(input);
    });
    const script = writeScript(`export default ({ agent, parallel }) => parallel([
      () => agent("unconfirmed task"), () => agent("confirmed task"),
    ]);`);
    let failure: unknown;
    try {
      try {
        await runWorkflow(script, {
          coordRoot: root,
          spawners: { codex: async () => okSpawn("finished") },
          defaultAdapter: "codex",
          concurrency: 1,
          ...quiet,
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      const proof = proofAt(failure);
      expect(proof.run.status).toBe("failed");
      expect(proof.agents.map((agent) => agent.status)).toEqual(["failed", "succeeded"]);
      expect(proof.agents[0]?.cost_usd).toBe(0.01);
      const transcript = readFileSync(
        join(root, ".harnery", "workflows", proof.run.id, "transcript.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        transcript.filter((event) => event.event === "agent.end").map((event) => event.id),
      ).toEqual(["a2"]);
      end.mockRestore();
      const calls: SpawnRequest[] = [];
      const retried = await runWorkflow(script, {
        coordRoot: root,
        spawners: {
          codex: async (request) => {
            calls.push(request);
            return okSpawn("confirmed retry");
          },
        },
        defaultAdapter: "codex",
        concurrency: 1,
        resumeFrom: proof.run.id,
        ...quiet,
      });
      expect(retried.agentsSpawned).toBe(1);
      expect(retried.agentsCached).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.prompt).toContain("unconfirmed task");
    } finally {
      end.mockRestore();
    }
  });

  // Deferred: the helper reads the current generation instead of the dispatch generation.
  test.todo("stale completion cannot end or block a reassigned native generation", async () => {
    let started: Parameters<typeof actualStart>[0] | undefined;
    let replacementGeneration: ReturnType<typeof actualStart>["v3_generation_id"];
    const start = spyOn(childSessions, "startWorkflowChildSessionV3").mockImplementation(
      (input) => {
        started = input;
        return actualStart(input);
      },
    );
    try {
      const script = writeScript(`export default ({ agent }) => agent("bounded task");`);
      let failure: unknown;
      try {
        await runWorkflow(script, {
          coordRoot: root,
          spawners: {
            codex: async () => {
              expect(started).toBeDefined();
              actualEnd({ ...started!, cleanExit: false });
              const replacement = actualStart({
                ...started!,
                sessionId: "replacement-native-session",
              });
              replacementGeneration = replacement.v3_generation_id;
              return okSpawn("stale finished");
            },
          },
          defaultAdapter: "codex",
          ...quiet,
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(proofAt(failure).run.status).toBe("failed");
      expect((failure as Error).message).toContain("generation");
      const view = rebuild();
      const replacement = view.instances[liveInstanceIdV3(started!.instanceId)];
      expect(replacement?.generation_id).toBe(replacementGeneration!);
      expect(replacement?.phase).toBe("live");
      expect(replacement?.lifecycle_state).not.toBe("blocked");
      expect(Object.values(view.terminal_generations)).toHaveLength(1);
    } finally {
      start.mockRestore();
    }
  });
});

describe("helper limit on run workers", () => {
  const opusMedium = { max_model: "opus", max_effort: "medium" };
  const fullParent = {
    state: "full-access" as const,
    adapters: ["claude-code"],
    detail: "the parent runs unsandboxed",
  };

  function capture(): { requests: SpawnRequest[]; spawner: Spawner } {
    const requests: SpawnRequest[] = [];
    return {
      requests,
      spawner: async (req) => {
        requests.push(req);
        return okSpawn("ok");
      },
    };
  }

  function events(path: string): Array<Record<string, unknown> & { event: string }> {
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }

  function startKey(path: string): unknown {
    return events(path).find((event) => event.event === "agent.start")?.key;
  }

  test("a worker above the limit is lowered before proof, access, cost and spawn", async () => {
    const { requests, spawner } = capture();
    const estimated: Array<{ model?: unknown; effort?: unknown }> = [];
    const script = writeScript(`
      const opts = { model: "fable", effort: "max" };
      export default async ({ agent }) => {
        await agent("inspect", opts);
        return opts;
      };
    `);
    const report = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": spawner },
      helperLimit: () => opusMedium,
      policy: { max_cost_usd: 1, network: "allow" },
      estimateDispatchCost: (request) => {
        estimated.push({ model: request.model, effort: request.effort });
        return 0.1;
      },
      ...quiet,
    });
    expect(requests[0]?.model).toBe("opus");
    expect(requests[0]?.effort).toBe("medium");
    expect(estimated).toEqual([{ model: "opus", effort: "medium" }]);
    // The script's own options object is never mutated.
    expect(report.result).toEqual({ model: "fable", effort: "max" });
    const proof = JSON.parse(readFileSync(report.proofPath, "utf8")) as WorkflowProof;
    expect(proof.agents[0]?.model).toBe("opus");
    const all = events(report.transcriptPath);
    const lowered = all.find((event) => event.event === "helper_limit.lowered");
    expect(lowered).toMatchObject({
      asked_model: "fable",
      asked_effort: "max",
      sent_model: "opus",
      sent_effort: "medium",
    });
    const start = all.find((event) => event.event === "agent.start");
    expect(start).toMatchObject({ model: "opus", effort: "medium" });
  });

  test("the access decision sees the lowered values and keeps the worker sandboxed", async () => {
    writeFileSync(
      join(root, ".harnery", "config.jsonc"),
      JSON.stringify({
        workflow: {
          workerFullAccess: {
            enabled: true,
            floors: {
              "claude-code": [
                { model: "fable", minEffort: "high" },
                { model: "opus", minEffort: "high" },
              ],
            },
          },
        },
      }),
    );
    const script = `
      export default async ({ agent }) => [
        await agent("a", { model: "fable", effort: "max", label: "fable" }),
        await agent("b", { model: "opus", effort: "max", label: "opus" }),
      ];
    `;
    const unlimited = capture();
    const free = await runWorkflow(writeScript(script), {
      coordRoot: root,
      spawners: { "claude-code": unlimited.spawner },
      detectParentAccess: () => fullParent,
      ...quiet,
    });
    expect(unlimited.requests.map((req) => req.access)).toEqual(["full-access", "full-access"]);
    expect(free.agentsSpawned).toBe(2);

    const limited = capture();
    const report = await runWorkflow(writeScript(script), {
      coordRoot: root,
      spawners: { "claude-code": limited.spawner },
      detectParentAccess: () => fullParent,
      helperLimit: () => opusMedium,
      ...quiet,
    });
    expect(limited.requests.every((req) => req.access === undefined)).toBe(true);
    const proof = JSON.parse(readFileSync(report.proofPath, "utf8")) as WorkflowProof;
    expect(proof.agents[0]?.access).toMatchObject({
      mode: "sandboxed",
      reason: "effort_below_floor",
      detail: "opus at effort medium is below the high floor",
    });
    expect(proof.agents[1]?.access).toMatchObject({
      mode: "sandboxed",
      reason: "effort_below_floor",
      detail: "opus at effort medium is below the high floor",
    });
  });

  test("the resume key changes only when the limit changes the worker", async () => {
    const run = async (body: string, helperLimit?: () => typeof opusMedium | null) => {
      const { spawner } = capture();
      const report = await runWorkflow(writeScript(body), {
        coordRoot: root,
        spawners: { "claude-code": spawner },
        ...(helperLimit ? { helperLimit } : {}),
        ...quiet,
      });
      return startKey(report.transcriptPath);
    };
    const above = `export default ({ agent }) => agent("x", { model: "fable", effort: "max" });`;
    const within = `export default ({ agent }) => agent("x", { model: "sonnet", effort: "low" });`;
    expect(await run(above)).not.toEqual(await run(above, () => opusMedium));
    expect(await run(within)).toEqual(await run(within, () => opusMedium));
  });

  test("an unnamed model, a worker within the limit, and an unranked adapter are untouched", async () => {
    const { requests, spawner } = capture();
    const report = await runWorkflow(
      writeScript(`
        export default async ({ agent }) => [
          await agent("none"),
          await agent("cheap", { model: "haiku" }),
          await agent("within", { model: "sonnet", effort: "low" }),
          await agent("cursor", { adapter: "cursor", model: "fable-max" }),
        ];
      `),
      {
        coordRoot: root,
        spawners: { "claude-code": spawner, cursor: spawner },
        helperLimit: () => opusMedium,
        ...quiet,
      },
    );
    expect(requests.map((req) => [req.model, req.effort])).toEqual([
      [undefined, undefined],
      ["haiku", undefined],
      ["sonnet", "low"],
      ["fable-max", undefined],
    ]);
    expect(events(report.transcriptPath).some((e) => e.event === "helper_limit.lowered")).toBe(
      false,
    );
  });

  test("usage is recorded once per dispatched worker, never for a replay", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const body = `
      export default async ({ agent }) => [
        await agent("high", { model: "fable", effort: "max" }),
        await agent("low", { model: "sonnet" }),
      ];
    `;
    const script = writeScript(body);
    const first = await runWorkflow(script, {
      coordRoot: root,
      spawners: { "claude-code": capture().spawner },
      helperLimit: () => opusMedium,
      recordHelperUsage: (line) => lines.push({ ...line }),
      ...quiet,
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      kind: "run-worker",
      tool: "claude-code",
      session_id: first.runId,
      agent_id: `${first.runId}-a1`,
      asked_model: "fable",
      asked_effort: "max",
      sent_model: "opus",
      sent_effort: "medium",
      lowered: true,
    });
    expect(typeof lines[0]?.ts).toBe("string");
    expect(lines[1]).toMatchObject({ asked_model: "sonnet", sent_model: "sonnet", lowered: false });
    expect(lines[1]?.asked_effort).toBeUndefined();

    const replay = await runWorkflow(writeScript(body), {
      coordRoot: root,
      spawners: { "claude-code": capture().spawner },
      helperLimit: () => opusMedium,
      recordHelperUsage: (line) => lines.push({ ...line }),
      resumeFrom: first.runId,
      ...quiet,
    });
    expect(replay.agentsCached).toBe(2);
    expect(lines).toHaveLength(2);
  });

  test("a model-only limit lowers the model and keeps the worker's stated effort", async () => {
    const { requests, spawner } = capture();
    await runWorkflow(
      writeScript(`export default ({ agent }) => agent("x", { model: "opus", effort: "high" });`),
      {
        coordRoot: root,
        spawners: { "claude-code": spawner },
        helperLimit: () => ({ max_model: "haiku" }),
        ...quiet,
      },
    );
    expect(requests[0]?.model).toBe("haiku");
    expect(requests[0]?.effort).toBe("high");
  });

  test("a throwing usage recorder does not fail the run", async () => {
    const { requests, spawner } = capture();
    const report = await runWorkflow(
      writeScript(`export default ({ agent }) => agent("x", { model: "fable" });`),
      {
        coordRoot: root,
        spawners: { "claude-code": spawner },
        helperLimit: () => opusMedium,
        recordHelperUsage: () => {
          throw new Error("disk full");
        },
        ...quiet,
      },
    );
    expect(report.agentsSpawned).toBe(1);
    expect(requests[0]?.model).toBe("opus");
  });
});
