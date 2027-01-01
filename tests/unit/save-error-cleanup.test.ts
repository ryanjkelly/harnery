import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../helpers/remove-dir.ts";

// A save writes a temp file, publishes it, then removes what is left. When both
// the publish and the removal fail, the publish error is the one to report.
// When the save succeeded and its temp file stays behind, the removal error is.

const REPO = join(import.meta.dir, "../..");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harn-save-error-"));
  mkdirSync(join(root, ".harnery"));
});

afterEach(() => removeDir(root));

/**
 * Run `body` where `publish` fails with ENOSPC and every removal with EBUSY for
 * paths matching `temp`, and return the error code it ends with, or "saved".
 * A process of its own: the replaced file calls would leak into other tests.
 */
function outcome(
  body: string,
  { publish, temp }: { publish?: "rename" | "link"; temp: RegExp },
): string {
  const script = `
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    import * as fsp from "node:fs/promises";
    const real = { ...fs };
    const realPromises = { ...fsp };
    const hit = (args) => args.some((arg) => typeof arg === "string" && ${temp}.test(arg));
    const fail = (code) => { throw Object.assign(new Error(code), { code }); };
    const guard = (call, code) => (...args) => (hit(args) ? fail(code) : call(...args));
    const guardAsync = (call, code) => async (...args) => (hit(args) ? fail(code) : call(...args));
    const publish = ${JSON.stringify(publish ?? null)};
    mock.module("node:fs", () => ({
      ...real,
      rmSync: guard(real.rmSync, "EBUSY"),
      unlinkSync: guard(real.unlinkSync, "EBUSY"),
      ...(publish ? { [publish + "Sync"]: guard(real[publish + "Sync"], "ENOSPC") } : {}),
    }));
    mock.module("node:fs/promises", () => ({
      ...realPromises,
      rm: guardAsync(realPromises.rm, "EBUSY"),
      ...(publish ? { [publish]: guardAsync(realPromises[publish], "ENOSPC") } : {}),
    }));
    const root = ${JSON.stringify(root)};
    const join = (...parts) => [root, ...parts].join("/");
    try {
      ${body}
      console.log("saved");
    } catch (error) {
      console.log(error.code ?? error.message);
    }`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { cwd: REPO, windowsHide: true });
  const output = child.stdout.toString().trim();
  return output || child.stderr.toString();
}

/** Paths under the root whose name matches, so a case proves its temp file existed. */
function left(temp: RegExp): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" }).filter((path) => temp.test(path));
}

const TRANSACTION = `
  const { eventV3Fixture } = await import("./tests/helpers/event-v3.ts");
  const { prepareAuthorityTransactionV3 } = await import("./src/core/events/v3/authority-outbox.ts");
  const event = eventV3Fixture("coord.lifecycle_changed", 1);
  const actor = "inst_fixture";
  const transaction_id = "txn_00000000-0000-4000-8000-000000000001";
  event.scope.instance_id = actor;
  event.provenance.attribution = {
    ...event.provenance.attribution,
    state: "verified",
    observer_instance_id: actor,
    subject_instance_id: actor,
  };
  Object.assign(event.payload, {
    actor_instance_id: actor,
    subject_instance_id: actor,
    new_state: "done",
    reason: "lifecycle_transition",
  });
  event.payload.authority.transaction_id = transaction_id;
  prepareAuthorityTransactionV3(root, {
    transaction_id,
    event,
    actor_instance_id: actor,
    subject_instance_id: actor,
    expected_prior_state_digest: "sha256:" + "a".repeat(64),
    desired_state_digest: "sha256:" + "b".repeat(64),
    mutation: { kind: "lifecycle.transition", state: "done" },
  });`;

const RECOVERY = `
  const { initializeEventLedgerV3 } = await import("./src/core/events/v3/bootstrap.ts");
  const { eventV3Paths } = await import("./src/core/events/v3/writer.ts");
  const { recoverInvalidEventLedgerV3 } = await import("./src/core/events/v3/recovery.ts");
  const input = {
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture-host",
    configDigest: "sha256:" + "a".repeat(64),
    approvalRecordId: "fixture",
  };
  initializeEventLedgerV3(input);
  real.appendFileSync(eventV3Paths(root).active, "{}\\n");
  recoverInvalidEventLedgerV3(input);`;

const APPROVAL = `
  const { createWorkflowApproval } = await import("./src/core/run/approvals.ts");
  createWorkflowApproval({
    coordRoot: root,
    runId: "wf-fixture",
    decisionId: "p1",
    policy: { name: "fixture", sha256: "a".repeat(64) },
    request: {},
    evaluation: {},
  });`;

const IMMUTABLE = `
  const { writeImmutableJson } = await import("./src/core/storage/durable-record.ts");
  writeImmutableJson(join("record.json"), { value: 1 });`;

const ZIP = `
  const { createZip } = await import("./src/lib/zip/index.ts");
  real.writeFileSync(join("input.txt"), "content");
  createZip(join("out.zip"), [join("input.txt")], { base: root });`;

/** Sites that rename the temp file, so a successful save leaves nothing behind. */
const RENAMED: Array<{ name: string; temp: RegExp; body: string }> = [
  {
    name: "guard records",
    temp: /state\.json\.tmp-/,
    body: `
      const { writeAtomicJson } = await import("./src/core/guard/storage.ts");
      writeAtomicJson(join("state.json"), { value: 1 }, "nonce");`,
  },
  {
    name: "fingerprint keys",
    temp: /\.json\.tmp-/,
    body: `
      const { loadOrCreateFingerprintKeyStoreV3 } = await import("./src/core/events/v3/fingerprint-keys.ts");
      loadOrCreateFingerprintKeyStoreV3(root);`,
  },
  {
    name: "closed epoch event files",
    temp: /rows\.tmp-/,
    body: `
      const { publishEventFileV3 } = await import("./src/core/events/v3/event-file.ts");
      publishEventFileV3(join("rows"), Buffer.from("row"));`,
  },
  {
    name: "ready events",
    temp: /\.tmp-\d+-/,
    body: `
      const { eventV3Fixture } = await import("./tests/helpers/event-v3.ts");
      const { writeEventV3 } = await import("./src/core/events/v3/writer.ts");
      writeEventV3(root, eventV3Fixture("tool.requested", 1));`,
  },
  {
    name: "self-update state",
    temp: /\.tmp$/,
    body: `
      const { freshAutoUpdateState, writeAutoUpdateState } = await import("./src/core/autoupdate/state.ts");
      writeAutoUpdateState(root, freshAutoUpdateState());`,
  },
  {
    name: "credential mirrors",
    temp: /\.tmp$/,
    body: `
      const { createLocalCredentials } = await import("./src/lib/op/local-credentials.ts");
      const source = { pullKey: "fixture", path: "mirror.json", account: "a", vault: "v", item: "i", fields: ["password"] };
      createLocalCredentials({ binName: "harn", repoRoot: root, sources: [source] })
        .writeLocalOpCredential(source, { password: "fixture" });`,
  },
  {
    name: "support packs",
    temp: /\.partial$/,
    body: `
      const { writeEventV3SupportPack } = await import("./src/core/events/v3/support-storage/pack-writer.ts");
      real.mkdirSync(join("authority", "diagnostics"), { recursive: true });
      real.writeFileSync(join("authority", "diagnostics", "alpha.json"), "{}\\n");
      await writeEventV3SupportPack({
        authority_root: join("authority"),
        output_directory: join("packs"),
        root_id: "root_fixture",
        genesis_id: "gen_fixture",
        verification_mode: "active-frozen-files",
        sources: [{
          relative_path: "diagnostics/alpha.json",
          family: "diagnostic",
          recorded_at: "2026-08-20T00:00:00.000Z",
          diagnostic_category: "join",
          diagnostic_reason: "safe_alpha",
        }],
        minimum_harnery_version: "0.36.0",
        created_at: "2026-08-29T00:00:00.000Z",
      });`,
  },
  {
    name: "staged QA snapshots",
    temp: /baseline\.tmp-/,
    body: `
      const { saveQaSnapshot } = await import("./src/lib/browser/qa-snapshot.ts");
      saveQaSnapshot("t", { viewport: "desktop", theme: "light", state: "default" }, {
        signature: { capturedAt: "2026-08-17T00:00:00Z", nodes: [], stylesheets: [] },
      }, { root });`,
  },
];

/** Sites that link the temp file, so a successful save still has to remove it. */
const LINKED: Array<{ name: string; temp: RegExp; body: string; saved: RegExp }> = [
  {
    name: "immutable records",
    temp: /record\.json\.tmp-/,
    saved: /record\.json$/,
    body: IMMUTABLE,
  },
  {
    name: "workflow approvals",
    temp: /request\.json\.tmp-/,
    saved: /request\.json$/,
    body: APPROVAL,
  },
  { name: "ZIP archives", temp: /\.zip-.*\.tmp$/, saved: /out\.zip$/, body: ZIP },
  {
    name: "authority transactions",
    temp: /\.ready\.json\.tmp-/,
    saved: /\.ready\.json$/,
    body: TRANSACTION,
  },
  {
    name: "ledger recovery intents",
    temp: /\.ready\.json\.tmp\./,
    saved: /\.ready\.json$/,
    body: RECOVERY,
  },
];

describe("a save whose temp file cannot be removed", () => {
  for (const { name, temp, body } of RENAMED) {
    test(`${name}: reports why the rename failed`, () => {
      expect(outcome(body, { publish: "rename", temp })).toBe("ENOSPC");
      expect(left(temp).length).toBeGreaterThan(0);
    });
  }

  test("a successful rename leaves nothing to report", () => {
    for (const { name, temp, body } of RENAMED.slice(0, 2)) {
      expect(outcome(body, { temp }), name).toBe("saved");
      expect(left(temp), name).toEqual([]);
    }
  });

  for (const { name, temp, body, saved } of LINKED) {
    test(`${name}: reports why the link failed`, () => {
      expect(outcome(body, { publish: "link", temp })).toBe("ENOSPC");
      expect(left(temp).length).toBeGreaterThan(0);
      expect(left(saved)).toEqual([]);
    });

    test(`${name}: reports the leftover copy after a successful link`, () => {
      expect(outcome(body, { temp })).toBe("EBUSY");
      expect(left(temp).length).toBeGreaterThan(0);
      expect(left(saved).length).toBeGreaterThan(0);
    });
  }

  test("a repeated immutable record still reports its leftover copy", () => {
    expect(outcome(IMMUTABLE, { temp: /never/ })).toBe("saved");
    expect(existsSync(join(root, "record.json"))).toBe(true);
    expect(outcome(IMMUTABLE, { temp: /record\.json\.tmp-/ })).toBe("EBUSY");
  });

  test("a refused download reports its own error, not its staging directory's", () => {
    const body = `
      const { installPinnedArchive } = await import("./src/lib/computer/archive.ts");
      const { createHash } = await import("node:crypto");
      const { posix } = await import("node:path");
      const bytes = Buffer.from("not an archive");
      await installPinnedArchive({
        artifact: {
          fileName: "tool.tar.gz",
          url: "https://example.test/tool.tar.gz",
          sha256: createHash("sha256").update(bytes).digest("hex"),
          version: "1",
          format: "tar.gz",
          executableEntry: "tool",
        },
        installDir: join("tool"),
        p: posix,
        fetch: async () => new Response(bytes),
      });`;
    const code = outcome(body, { temp: /\.(stage|download)-/ });
    expect(code).not.toBe("EBUSY");
    expect(code).not.toBe("saved");
    expect(code).toBe("Z_DATA_ERROR");
  });
});
