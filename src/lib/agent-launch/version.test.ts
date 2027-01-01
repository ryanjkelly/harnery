import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { plantFakeCli } from "../../../tests/helpers/fake-cli.ts";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { checkMinimumVersion, parseCliVersion, probeCliVersion } from "./version.ts";

describe("minimum CLI version", () => {
  const at = (line: string | null) => checkMinimumVersion({ minimumVersion: "2.3.2" }, line);

  test("reads the version out of a CLI's own line", () => {
    expect(parseCliVersion("opencode v2.3.2")).toMatchObject({ major: 2, minor: 3, patch: 2 });
    expect(parseCliVersion("2.1.233 (Claude Code)")).toMatchObject({ major: 2, patch: 233 });
    expect(parseCliVersion("local build")).toBeNull();
  });

  test("below, at and above; numbers are not compared as text", () => {
    expect(["opencode v2.0.11", "2.3.1", "1.18.32", "2.3.2-beta.1"].map(at)).toEqual(
      Array(4).fill("below"),
    );
    expect(["opencode v2.3.2", "2.3.10", "2.10.0", "3.0.0"].map(at)).toEqual(Array(4).fill("ok"));
  });

  test("an unreadable version or a CLI without a minimum is unknown", () => {
    expect(at(null)).toBe("unknown");
    expect(at("installed")).toBe("unknown");
    expect(checkMinimumVersion({}, "0.0.1")).toBe("unknown");
  });
});

describe("version probe", () => {
  let bin: string;
  let savedPath: string | undefined;
  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "cli-version-"));
    savedPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    removeDir(bin);
  });
  const env = () => process.env as Record<string, string>;

  test("asks an installed CLI once, however many launches wait on it", async () => {
    const log = join(bin, "log");
    plantFakeCli(
      bin,
      "probe-me",
      `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(log)}, "x"); console.log("probe-me v1.2.3");`,
    );
    const ask = () => probeCliVersion("probe-me", { cwd: bin, env: env() });
    expect(await Promise.all([ask(), ask()])).toEqual(["probe-me v1.2.3", "probe-me v1.2.3"]);
    expect(await ask()).toBe("probe-me v1.2.3");
    expect(readFileSync(log, "utf8")).toBe("x");
  });

  test("a missing or failing CLI has no version", async () => {
    expect(await probeCliVersion("no-such-cli-here", { cwd: bin, env: env() })).toBeNull();
    plantFakeCli(bin, "broken-cli", "process.exit(3);");
    expect(existsSync(join(bin, "broken-cli.fake.mjs"))).toBe(true);
    expect(await probeCliVersion("broken-cli", { cwd: bin, env: env() })).toBeNull();
  });
});
