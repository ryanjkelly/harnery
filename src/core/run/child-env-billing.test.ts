import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildChildEnv } from "./child-env.ts";

describe("buildChildEnv billing behavior", () => {
  const SAVED = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "CURSOR_API_KEY",
    "CURSOR_SESSION",
    "CODEX_HOME",
    "CODEX_THREAD_ID",
  ];
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const k of SAVED) saved.set(k, process.env[k]);
  });
  afterEach(() => {
    for (const k of SAVED) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("CURSOR_API_KEY survives the CURSOR* session scrub; session vars do not", () => {
    process.env.CURSOR_API_KEY = "key";
    process.env.CURSOR_SESSION = "sess";
    const env = buildChildEnv("wf-1");
    expect(env.CURSOR_API_KEY).toBe("key");
    expect(env.CURSOR_SESSION).toBeUndefined();
  });

  test("CODEX_HOME survives the CODEX* session scrub; thread identity does not", () => {
    process.env.CODEX_HOME = "/tmp/codex-auth-home";
    process.env.CODEX_THREAD_ID = "thread-1";
    const env = buildChildEnv("wf-1");
    expect(env.CODEX_HOME).toBe("/tmp/codex-auth-home");
    expect(env.CODEX_THREAD_ID).toBeUndefined();
  });

  test("subscriptionOnly deletes every API-key var", () => {
    process.env.ANTHROPIC_API_KEY = "a";
    process.env.OPENAI_API_KEY = "b";
    process.env.CURSOR_API_KEY = "c";
    const env = buildChildEnv("wf-1", { subscriptionOnly: true });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CURSOR_API_KEY).toBeUndefined();
    expect(env.HARNERY_WORKFLOW_CHILD).toBe("1");
    expect(env.HARNERY_WORKFLOW_RUN_ID).toBe("wf-1");
  });

  test("without subscriptionOnly, non-colliding key vars pass through", () => {
    process.env.ANTHROPIC_API_KEY = "a";
    process.env.OPENAI_API_KEY = "b";
    const env = buildChildEnv();
    expect(env.ANTHROPIC_API_KEY).toBe("a");
    expect(env.OPENAI_API_KEY).toBe("b");
  });

  test("stamps the agent id so in-flight activity attributes to one agent row", () => {
    // A child cannot be identified by its session id while it is running: the
    // adapter mints that and reports it only in the result envelope, once the
    // work is over. Passing the orchestrator's own id inward is what makes live
    // attribution possible at all.
    const env = buildChildEnv("wf-1", { agentId: "a2" });
    expect(env.HARNERY_WORKFLOW_RUN_ID).toBe("wf-1");
    expect(env.HARNERY_WORKFLOW_AGENT_ID).toBe("a2");
  });

  test("omits the agent id when the caller has none", () => {
    const env = buildChildEnv("wf-1");
    expect(env.HARNERY_WORKFLOW_AGENT_ID).toBeUndefined();
  });
});
