import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initializeV3Fixture,
  seedV3Session,
} from "../../../../../tests/helpers/event-v3-runtime.ts";
import { removeDir } from "../../../../../tests/helpers/remove-dir.ts";
import {
  assertPlainRenameRefused,
  holdWindowsFile,
} from "../../../../../tests/helpers/windows-file-lock.ts";
import { recordLiveHookSignalV3, resolveLiveEventLedgerRouteV3 } from "../live-routing.ts";
import { readHookProducerStateV3 } from "./recorder.ts";

const SESSION = "state-owner";
let root: string;
let producers: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harn-producer-state-"));
  producers = join(root, ".harnery", "ledgers", "v3", "private-producers", "codex");
  initializeV3Fixture(root);
  seedV3Session(root, SESSION);
});

afterEach(() => removeDir(root));

const stateFiles = () => readdirSync(producers).filter((name) => name.endsWith(".json"));

function expectPromptOpensTurn(): void {
  const route = resolveLiveEventLedgerRouteV3(root);
  if (route.state !== "v3") throw new Error(route.reason);
  expect(
    recordLiveHookSignalV3({
      coordRoot: root,
      route,
      eventName: "user-prompt-submit",
      adapter: "codex",
      instanceId: SESSION,
      payload: { session_id: SESSION, prompt: "go", raw: {} },
    }).state,
  ).toBe("recorded");
  expect(readHookProducerStateV3(root, "codex", SESSION)?.current_turn_id).toBeTruthy();
  expect(readdirSync(producers).filter((name) => name.includes(".tmp-"))).toEqual([]);
}

describe("producer state file", () => {
  test("is replaced in place and leaves no temporary file", () => {
    expect(stateFiles()).toHaveLength(1);
    expectPromptOpensTurn();
    expect(stateFiles()).toHaveLength(1);
  });

  test.skipIf(process.platform !== "win32")(
    "waits for another Windows process to let go of it",
    async () => {
      const state = join(producers, stateFiles()[0]!);
      const holder = await holdWindowsFile(state);
      try {
        // Proves the lock is in force, so the write below has to wait for it.
        assertPlainRenameRefused(state);
        holder.releaseSoon();
        expectPromptOpensTurn();
      } finally {
        await holder.stop();
      }
    },
    { timeout: 30_000 },
  );
});
