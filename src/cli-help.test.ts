import { describe, expect, test } from "bun:test";
import { configureCompactRootHelp } from "./cli-help.ts";
import { createHarneryProgram } from "./commander.ts";

describe("configureCompactRootHelp", () => {
  test("renders compact multi-column root help by default and full descriptions with --all", () => {
    const compactProgram = createHarneryProgram({ binName: "harn" });
    configureCompactRootHelp(compactProgram, ["--help"]);
    const compact = compactProgram.helpInformation();

    const fullProgram = createHarneryProgram({ binName: "harn" });
    configureCompactRootHelp(fullProgram, ["--help", "--all"]);
    const full = fullProgram.helpInformation();

    expect(compact).toContain("harn --help --all");
    expect(compact).toContain("agents");
    expect(compact).toContain("artifacts");
    expect(compact).toContain("doctor");
    expect(compact.length).toBeLessThan(full.length / 2);
    expect(full).toContain("Manage repository-local working artifacts");
  });
});
