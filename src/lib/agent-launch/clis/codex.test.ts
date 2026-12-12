import { describe, expect, test } from "bun:test";
import type { LaunchRequest } from "../types.ts";
import { codexProfile } from "./codex.ts";

const base: LaunchRequest = {
  cli: "codex",
  prompt: "P",
  cwd: "/w",
  timeoutMs: 1000,
  outputFile: "/tmp/out.txt",
};
const head = [
  "codex",
  "exec",
  "P",
  "--output-last-message",
  "/tmp/out.txt",
  "--skip-git-repo-check",
];

describe("codex profile", () => {
  test("default is workspace-write; read-only is the vendor sandbox", () => {
    expect(codexProfile.facts.readOnly).toBe("os-sandbox");
    expect(codexProfile.buildArgv(base)).toEqual([...head, "--sandbox", "workspace-write"]);
    expect(codexProfile.buildArgv({ ...base, readOnly: true, model: "m", effort: "low" })).toEqual([
      ...head,
      "--sandbox",
      "read-only",
      "--model",
      "m",
      "-c",
      'model_reasoning_effort="low"',
    ]);
  });

  test("writable roots, lean flags, images and full access", () => {
    expect(
      codexProfile.buildArgv({ ...base, writableRoots: ["/a"], lean: true, images: ["/i.png"] }),
    ).toEqual([
      ...head,
      "--sandbox",
      "workspace-write",
      "-c",
      'sandbox_workspace_write.writable_roots=["/a"]',
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "-i",
      "/i.png",
    ]);
    expect(codexProfile.buildArgv({ ...base, fullAccess: true })).toEqual([
      ...head,
      "--sandbox",
      "danger-full-access",
    ]);
  });

  test("skipping project instructions is limited to read-only launches", () => {
    expect(() => codexProfile.buildArgv({ ...base, projectDocs: false })).toThrow(/read-only/);
    expect(() => codexProfile.buildArgv({ ...base, projectDocs: false, fullAccess: true })).toThrow(
      /read-only/,
    );
    expect(codexProfile.buildArgv({ ...base, projectDocs: false, readOnly: true })).toEqual([
      ...head,
      "--sandbox",
      "read-only",
      "-c",
      "project_doc_max_bytes=0",
    ]);
  });

  test("requires an output file", () => {
    expect(() => codexProfile.buildArgv({ ...base, outputFile: undefined })).toThrow(/result file/);
  });

  test("reply prefers the output file", () => {
    const run = { stderr: "", exitCode: 0, timedOut: false, durationMs: 1 };
    expect(codexProfile.parseReply({ ...run, stdout: "log", outputFileText: " done\n" })).toEqual({
      ok: true,
      text: "done",
    });
    expect(codexProfile.parseReply({ ...run, stdout: "x", exitCode: 2 }).error).toBe(
      "codex exited 2: x",
    );
  });
});
