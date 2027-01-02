import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import {
  pressureRecordFixture,
  resourceStatusFixture,
} from "../../../../tests/helpers/resource-status.ts";
import type { PressureAssessment } from "../../diagnostics/contract.ts";
import { supervisorPaths } from "../../supervisor/storage.ts";
import { resourceWarningIfChanged } from "./prompt-context.ts";

const NAMED_ID = "8c1f2c0e-0000-4000-8000-000000000011";
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harn-prompt-resource-"));
});
afterEach(() => removeDir(root));

function nameTheOwner(): void {
  const active = join(root, ".harnery", "active");
  mkdirSync(active, { recursive: true });
  writeFileSync(join(active, `${NAMED_ID}.json`), JSON.stringify({ name: "Named" }));
}

const elevated: Partial<PressureAssessment> = {
  state: "elevated",
  limiting_resource: "memory",
  recommended_action: "limit-heavy-work",
  summary: "Memory stalls have been rising for two samples, so limit new heavy work.",
  guidance: [
    {
      workload_class: "lightweight",
      recommendation: "proceed",
      summary: "Reads and edits are unaffected.",
    },
    {
      workload_class: "cpu-heavy",
      recommendation: "limit-heavy-work",
      summary: "Let a running build finish before starting another.",
    },
    {
      workload_class: "memory-heavy",
      recommendation: "avoid-new-heavy-work",
      summary: "Hold off on a browser capture until the stalls clear.",
    },
    {
      workload_class: "storage-heavy",
      recommendation: "proceed",
      summary: "Disk space is not the constraint.",
    },
  ],
};

test("missing and normal resource caches add no prompt noise", () => {
  expect(resourceWarningIfChanged(root, "self")).toBe("");
  resourceStatusFixture(root);
  expect(resourceWarningIfChanged(root, "self")).toBe("");
  expect(resourceWarningIfChanged(root, "self")).toBe("");
});

test("invalid instance identifiers cannot create resource hash paths", () => {
  resourceStatusFixture(root);
  const before = readdirSync(join(root, ".harnery")).sort();
  for (const id of ["", "../outside", "session/child", "session\\child", ".", "a".repeat(129)]) {
    expect(resourceWarningIfChanged(root, id)).toBe("");
  }
  expect(readdirSync(join(root, ".harnery")).sort()).toEqual(before);
});

test("the notice deduplicates by scope, state, and recommended action", () => {
  resourceStatusFixture(root);
  pressureRecordFixture(root, { assessment: elevated });
  const first = resourceWarningIfChanged(root, "self");
  expect(first).toContain("Memory stalls have been rising");
  expect(first).toContain(
    "Renders, video encodes, builds and test runs: Let a running build finish",
  );
  expect(first).toContain(
    "Browser captures, page QA and large renders: Hold off on a browser capture",
  );
  expect(resourceWarningIfChanged(root, "self")).toBe("");

  // A numeric-only change keeps the same key and must not re-emit.
  pressureRecordFixture(root, {
    assessment: {
      ...elevated,
      sample_age_ms: 1_000,
      evidence: [
        {
          dimension: "memory_stall",
          state: "supported",
          observed_value: 44,
          unit: "percent",
          sample_count: 4,
        },
      ],
    },
  });
  expect(resourceWarningIfChanged(root, "self")).toBe("");

  // A contributor-only change also keeps the same key.
  pressureRecordFixture(root, {
    assessment: {
      ...elevated,
      contributors: [
        {
          finding_id: "finding:a",
          finding_kind: "process.memory-pressure",
          finding_class: "attribution",
          severity: "warning",
          summary: "One process holds 1.2 GiB.",
          scope_kind: "process",
          scope_id: "11",
          occurrence_count: 2,
          attribution_state: "attributed",
          attribution_confidence: "exact",
          owner_kind: "agent",
          owner_id: NAMED_ID,
        },
      ],
    },
  });
  expect(resourceWarningIfChanged(root, "self")).toBe("");

  // Each session keeps its own key.
  expect(resourceWarningIfChanged(root, "other")).toContain("Resource update");
});

test("a changed recommended action re-emits and the recovery notice is sent once", () => {
  resourceStatusFixture(root);
  pressureRecordFixture(root, { assessment: elevated });
  expect(resourceWarningIfChanged(root, "self")).toContain("Resource update");
  pressureRecordFixture(root, {
    assessment: {
      ...elevated,
      state: "critical",
      recommended_action: "avoid-new-heavy-work",
      summary: "Memory is fully stalled, so do not start new heavy work.",
    },
  });
  expect(resourceWarningIfChanged(root, "self")).toContain(
    "Memory is fully stalled, so do not start new heavy work.",
  );
  pressureRecordFixture(root);
  expect(resourceWarningIfChanged(root, "self")).toContain("warning has cleared");
  expect(resourceWarningIfChanged(root, "self")).toBe("");
  expect(resourceWarningIfChanged(root, "self")).toBe("");
});

test("the notice never promises a safe agent count", () => {
  resourceStatusFixture(root);
  pressureRecordFixture(root, { assessment: elevated });
  const notice = resourceWarningIfChanged(root, "self");
  expect(notice).not.toMatch(/\b\d+\s+(more\s+)?(agents?|subagents?|parallel)\b/i);
});

test("crowded processors never reach the notice every agent reads", () => {
  resourceStatusFixture(root);
  const crowded: Partial<PressureAssessment> = {
    state: "elevated",
    limiting_resource: "cpu",
    recommended_action: "proceed",
    summary: "The Linux guest is under elevated processor contention.",
  };
  pressureRecordFixture(root, { assessment: crowded });
  expect(resourceWarningIfChanged(root, "self")).toBe("");
  // An older observer still recommends a limit for the same state.
  pressureRecordFixture(root, {
    assessment: { ...crowded, recommended_action: "limit-heavy-work" },
  });
  expect(resourceWarningIfChanged(root, "self")).toBe("");
  pressureRecordFixture(root);
  expect(resourceWarningIfChanged(root, "self")).toBe("");

  // After a real memory warning it only says that the warning is over.
  pressureRecordFixture(root, { assessment: elevated });
  expect(resourceWarningIfChanged(root, "self")).toContain("Resource update");
  pressureRecordFixture(root, { assessment: crowded });
  const cleared = resourceWarningIfChanged(root, "self");
  expect(cleared).toContain("has cleared");
  expect(cleared).not.toContain("processor");
  expect(resourceWarningIfChanged(root, "self")).toBe("");
});

test("names an owner only when the contributor attribution is exact", () => {
  nameTheOwner();
  resourceStatusFixture(root);
  pressureRecordFixture(root, {
    assessment: {
      ...elevated,
      contributors: [
        {
          finding_id: "finding:a",
          finding_kind: "process.memory-pressure",
          finding_class: "attribution",
          severity: "warning",
          summary: "One process holds 1.2 GiB.",
          scope_kind: "process",
          scope_id: "11",
          occurrence_count: 1,
          attribution_state: "attributed",
          attribution_confidence: "exact",
          owner_kind: "agent",
          owner_id: NAMED_ID,
        },
        {
          finding_id: "finding:b",
          finding_kind: "group.memory-pressure",
          finding_class: "attribution",
          severity: "warning",
          summary: "An unowned group holds 2 GiB.",
          scope_kind: "group",
          scope_id: "22",
          occurrence_count: 1,
          attribution_state: "unattributed",
          attribution_confidence: "none",
          owner_kind: "agent",
          owner_id: "agent-Guessed",
        },
      ],
    },
  });
  const notice = resourceWarningIfChanged(root, "self");
  expect(notice).toContain("agent-Named");
  expect(notice).not.toContain("agent-Guessed");
  expect(notice).not.toContain(NAMED_ID);
});

test("a lost pressure record produces one advisory and never stops coordination", () => {
  resourceStatusFixture(root);
  pressureRecordFixture(root, { assessment: elevated });
  expect(resourceWarningIfChanged(root, "self")).toContain("Resource update");
  unlinkSync(supervisorPaths(root).pressure);
  const notice = resourceWarningIfChanged(root, "self");
  expect(notice).toContain("continue normal coordination");
  expect(notice).toContain("cannot be determined");
  expect(resourceWarningIfChanged(root, "self")).toBe("");
});

test("prompt guidance uses the configured command name", () => {
  resourceStatusFixture(root);
  writeFileSync(join(root, ".harnery", "config.jsonc"), JSON.stringify({ binName: "project" }));
  pressureRecordFixture(root, { assessment: elevated });
  expect(resourceWarningIfChanged(root, "self")).toContain("project resources status --json");
});
