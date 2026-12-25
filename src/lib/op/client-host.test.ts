import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { createOpClient, OpWriteRefusedError, PASSWORD_PLACEHOLDER } from "./client.ts";
import { isWslRuntime } from "./detect.ts";
import { which as whichSync } from "./process.ts";
import type { OpHostConfig } from "./types.ts";

const posix = process.platform !== "win32";

let work = "";
let originalOpBin: string | undefined;

/**
 * A fake `op` that logs each call's argv to calls.log and serves item.json.
 * `item edit` copies the template file back to item.json; `item create` saves
 * stdin to created.json; `document get --out-file` writes doc.txt's content.
 * MOCK_OP_STDERR makes every call fail with that message.
 */
function installMockOp(item: unknown): { calls: () => string[]; itemPath: string } {
  const itemPath = join(work, "item.json");
  const logPath = join(work, "calls.log");
  writeFileSync(itemPath, JSON.stringify(item));
  writeFileSync(join(work, "doc.txt"), "document-body");
  const opPath = join(work, "mock-op.sh");
  writeFileSync(
    opPath,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logPath}"
if [[ -n "\${MOCK_OP_STDERR:-}" ]]; then echo "$MOCK_OP_STDERR" >&2; exit 1; fi
case "$1 $2" in
  "item get") cat "${itemPath}" ;;
  "item edit")
    template=""
    for arg in "$@"; do case "$arg" in --template=*) template="\${arg#--template=}" ;; esac; done
    cp "$template" "${itemPath}"; cat "${itemPath}" ;;
  "item create") cat > "${work}/created.json"; echo '{"id":"new-1","title":"created"}' ;;
  "document get")
    out=""; prev=""
    for arg in "$@"; do [[ "$prev" == "--out-file" ]] && out="$arg"; prev="$arg"; done
    cp "${work}/doc.txt" "$out" ;;
  "vault list") echo '[{"id":"v1","name":"Dev"}]' ;;
  "item list") cat "${work}/list.json" ;;
  *) exit 90 ;;
esac
`,
  );
  chmodSync(opPath, 0o700);
  process.env.OP_BIN = opPath;
  return {
    itemPath,
    calls: () =>
      existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : [],
  };
}

function client(overrides: Partial<OpHostConfig> = {}) {
  return createOpClient({
    binName: "harn",
    repoRoot: work,
    writes: "allowed",
    editDirPrefix: "harn-op-test-",
    onLabelDrift: () => {},
    ...overrides,
  });
}

beforeEach(() => {
  originalOpBin = process.env.OP_BIN;
  work = mkdtempSync(join(tmpdir(), "harn-op-client-"));
  delete process.env.MOCK_OP_STDERR;
});

afterEach(() => {
  if (originalOpBin === undefined) delete process.env.OP_BIN;
  else process.env.OP_BIN = originalOpBin;
  delete process.env.MOCK_OP_STDERR;
  removeDir(work);
});

describe.if(posix)("createOpClient against a fake op", () => {
  test("setFields performs one get and one edit and preserves unrelated content", async () => {
    const mock = installMockOp({
      id: "item-1",
      title: "Original item",
      category: "LOGIN",
      fields: [
        { id: "username", label: "username", type: "STRING", value: "before" },
        { id: "keep", label: "keep_me", type: "STRING", value: "untouched" },
      ],
      sections: [{ id: "api", label: "API" }],
      files: [{ id: "document-1", name: "certificate.pem" }],
    });

    const result = await client().setFields(
      { item: "Example", vault: "Dev" },
      [
        { field: "username", value: "after" },
        {
          field: "api_secret",
          value: "sensitive-value",
          create: true,
          type: "concealed",
          section: "API",
        },
        { field: "json_config", value: '{ "enabled": true }', create: true, minify: true },
      ],
      { title: "Updated item" },
    );

    expect(mock.calls().map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual([
      "item get",
      "item edit",
    ]);
    expect(JSON.stringify(result)).not.toContain("sensitive-value");
    expect(result).toEqual({
      fields: [
        { field: "username", created: false, changed: true, concealed: false },
        { field: "api_secret", created: true, changed: true, concealed: true },
        { field: "json_config", created: true, changed: true, concealed: false },
      ],
      titleChanged: true,
    });
    const edited = JSON.parse(readFileSync(mock.itemPath, "utf8")) as {
      title: string;
      fields: Array<{ label: string; value: string; type: string; section?: { id?: string } }>;
      files: Array<{ id: string; name: string }>;
    };
    expect(edited.title).toBe("Updated item");
    expect(edited.fields.find((f) => f.label === "keep_me")?.value).toBe("untouched");
    expect(edited.fields.find((f) => f.label === "api_secret")).toMatchObject({
      value: "sensitive-value",
      type: "CONCEALED",
      section: { id: "api" },
    });
    expect(edited.fields.find((f) => f.label === "json_config")?.value).toBe('{"enabled":true}');
    expect(edited.files).toEqual([{ id: "document-1", name: "certificate.pem" }]);
  });

  test("reports duplicate labels, names the host CLI, and repairs only with dedupe", async () => {
    installMockOp({
      id: "item-1",
      fields: [
        { id: "a", label: "api_secret", type: "CONCEALED", value: "old-a" },
        { id: "b", label: "api_secret", type: "CONCEALED", value: "old-b" },
      ],
    });
    const op = client();
    expect((await op.getItemFields({ item: "Example" })).duplicate_fields).toEqual({
      api_secret: 2,
    });
    await expect(op.getField({ item: "Example" }, "api_secret")).rejects.toThrow(
      "use harn op set --dedupe",
    );
    await expect(op.setField({ item: "Example" }, "api_secret", "new")).rejects.toThrow(
      "pass --dedupe",
    );
    const result = await op.setField({ item: "Example" }, "api_secret", "new", { dedupe: true });
    expect(result.deduplicated).toBe(1);
    expect(await op.getField({ item: "Example" }, "api_secret")).toBe("new");
  });

  test("setField reports changed when moving an existing field to a new section or changing type", async () => {
    const mock = installMockOp({
      id: "item-1",
      title: "Dev AI",
      sections: [{ id: "existing", label: "EXISTING" }],
      fields: [{ id: "f1", label: "gemini_api_key", type: "STRING", value: "same-secret" }],
    });
    const op = client();
    const moved = await op.setField(
      { item: "Dev AI", vault: "Dev" },
      "gemini_api_key",
      "same-secret",
      {
        section: "GEMINI",
        create: true,
        type: "concealed",
      },
    );
    expect(moved).toMatchObject({
      created: false,
      changed: true,
      concealed: true,
      deduplicated: 0,
    });
    const edited = JSON.parse(readFileSync(mock.itemPath, "utf8")) as {
      sections: Array<{ id: string; label: string }>;
      fields: Array<{ label: string; type: string; section?: { id: string; label: string } }>;
    };
    expect(edited.sections).toContainEqual({ id: "add_gemini", label: "GEMINI" });
    expect(edited.fields.find((f) => f.label === "gemini_api_key")).toMatchObject({
      type: "CONCEALED",
      section: { id: "add_gemini", label: "GEMINI" },
    });
  });

  test("masks concealed values unless revealed", async () => {
    installMockOp({
      fields: [
        { label: "user", type: "STRING", value: "alice" },
        { label: "token", type: "CONCEALED", value: "s3cret" },
        { label: "seed", type: "STRING", value: "otpauth://totp/x?secret=ABC" },
      ],
    });
    const op = client();
    expect((await op.getItemFields({ item: "Example" })).fields).toEqual({
      user: "alice",
      token: "••••••",
      seed: "••••••",
    });
    expect((await op.getItemFields({ item: "Example" }, { reveal: true })).fields.token).toBe(
      "s3cret",
    );
  });

  test("a read-only host refuses every write before starting a process", async () => {
    const mock = installMockOp({ fields: [{ label: "f", value: "v" }] });
    const op = client({ writes: "refused" });
    const t = { item: "Example", vault: "Dev" };
    const attempts = [
      () => op.setField(t, "f", "x"),
      () => op.setFields(t, [{ field: "f", value: "x" }]),
      () => op.setWebsites(t, [{ label: "website", url: "https://example.com" }]),
      () => op.setTitle(t, "x"),
      () => op.moveItem(t, "Other"),
      () => op.deleteField(t, "f"),
      () => op.createItem(t, { title: "x" }),
      () => op.createDocument(t, "/tmp/x"),
      () => op.shareItem(t),
    ];
    for (const attempt of attempts)
      await expect(attempt()).rejects.toBeInstanceOf(OpWriteRefusedError);
    expect(mock.calls()).toEqual([]);
    expect(await op.getField(t, "f")).toBe("v");
  });

  test("sends an aliased account's ID and applies the default account", async () => {
    const mock = installMockOp({ fields: [] });
    const op = client({
      defaultAccount: "team.example.com",
      accountIds: { "Team.Example.com": "ACCT123" },
    });
    await op.listVaults();
    await op.listVaults("other.example.com");
    expect(mock.calls()).toEqual([
      "vault list --format json --account ACCT123",
      "vault list --format json --account other.example.com",
    ]);
  });

  test("explains an ambiguous account with the host's command", async () => {
    installMockOp({});
    process.env.MOCK_OP_STDERR = '[ERROR] found multiple accounts for filter "a@example.com"';
    await expect(client().listVaults()).rejects.toThrow("account_uuid from harn op accounts");
  });

  test("creates an item from a stdin template and fills a Password item's password", async () => {
    installMockOp({});
    const created = await client().createItem(
      { vault: "Dev" },
      { title: "New", category: "password" },
    );
    expect(created).toEqual({ id: "new-1", title: "created" });
    const template = JSON.parse(readFileSync(join(work, "created.json"), "utf8")) as {
      category: string;
      fields: Array<{ purpose?: string; value?: string }>;
    };
    expect(template.category).toBe("PASSWORD");
    expect(template.fields.find((f) => f.purpose === "PASSWORD")?.value).toBe(PASSWORD_PLACEHOLDER);
  });

  test("maps a Login's username, password, notes and website to the built-in fields", async () => {
    installMockOp({});
    await client().createItem(
      { vault: "Dev" },
      {
        title: "Site",
        fields: [
          { label: "username", value: "me@example.com" },
          { label: "password", value: "s3cret" },
          { label: "website", value: "https://example.com" },
          { label: "notesPlain", value: "why" },
          { label: "api_key", value: "k", type: "concealed" },
        ],
      },
    );
    const template = JSON.parse(readFileSync(join(work, "created.json"), "utf8")) as {
      category: string;
      urls?: Array<{ href: string; primary: boolean }>;
      fields: Array<{
        id?: string;
        label?: string;
        purpose?: string;
        type?: string;
        value?: string;
      }>;
    };
    expect(template.category).toBe("LOGIN");
    const byLabel = Object.fromEntries(template.fields.map((f) => [f.label, f]));
    expect(byLabel.username).toMatchObject({
      purpose: "USERNAME",
      type: "STRING",
      value: "me@example.com",
    });
    expect(byLabel.password).toMatchObject({
      purpose: "PASSWORD",
      type: "CONCEALED",
      value: "s3cret",
    });
    expect(byLabel.notesPlain).toMatchObject({ purpose: "NOTES" });
    expect(byLabel.api_key).toMatchObject({ type: "CONCEALED" });
    expect(byLabel.website).toBeUndefined();
    expect(template.urls).toEqual([{ href: "https://example.com", primary: true }]);
  });

  describe("websites", () => {
    const item = () => ({
      id: "item-1",
      category: "LOGIN",
      fields: [{ id: "password", label: "password", type: "CONCEALED", value: "keep" }],
      urls: [
        { label: "Remote", primary: true, href: "https://old.example.com/" },
        { label: "Local", href: "http://nas:5000/" },
        { href: "https://plain.example.com/" },
      ],
    });
    const stored = (path: string) =>
      JSON.parse(readFileSync(path, "utf8")) as ReturnType<typeof item>;

    test("changes several addresses in one edit and keeps everything else", async () => {
      const mock = installMockOp(item());
      const result = await client().setWebsites({ item: "NAS" }, [
        { label: "Remote", url: "https://new.example.com/" },
        { label: "website", url: "https://plain2.example.com/" },
      ]);
      expect(result.updates[0]).toEqual({
        label: "Remote",
        before: "https://old.example.com/",
        after: "https://new.example.com/",
        created: false,
        changed: true,
      });
      expect(mock.calls().map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual([
        "item get",
        "item edit",
      ]);
      expect(stored(mock.itemPath)).toEqual({
        ...item(),
        urls: [
          { label: "Remote", primary: true, href: "https://new.example.com/" },
          { label: "Local", href: "http://nas:5000/" },
          { href: "https://plain2.example.com/" },
        ],
      });
    });

    test("adds a missing label only with create, and writes nothing when nothing changes", async () => {
      const mock = installMockOp(item());
      const op = client();
      const t = { item: "NAS" };
      const add = [{ label: "Backup", url: "https://b.example.com/" }];
      await expect(op.setWebsites(t, add)).rejects.toThrow("pass --create to add it");
      await op.setWebsites(t, [{ label: "Local", url: "http://nas:5000/" }]);
      expect(mock.calls().some((c) => c.startsWith("item edit"))).toBe(false);
      await op.setWebsites(t, add, { create: true });
      expect(stored(mock.itemPath).urls.at(-1)).toEqual({
        label: "Backup",
        href: "https://b.example.com/",
      });
    });

    test("refuses an ambiguous label", async () => {
      const mock = installMockOp({
        urls: [
          { label: "Remote", href: "https://a.example.com/" },
          { label: "Remote", href: "https://b.example.com/" },
        ],
      });
      await expect(
        client().setWebsites({ item: "NAS" }, [{ label: "Remote", url: "https://c.example.com/" }]),
      ).rejects.toThrow("2 websites are labelled 'Remote'");
      expect(mock.calls().some((c) => c.startsWith("item edit"))).toBe(false);
      installMockOp({
        urls: [
          { label: "website", href: "https://a.example.com/" },
          { href: "https://b.example.com/" },
        ],
      });
      await expect(
        client().setWebsites({ item: "NAS" }, [
          { label: "website", url: "https://c.example.com/" },
        ]),
      ).rejects.toThrow("2 websites are labelled 'website'");
    });

    test("fails when op's response lost or kept an address", async () => {
      const mock = installMockOp(item());
      const path = process.env.OP_BIN as string;
      const script = readFileSync(path, "utf8");
      writeFileSync(path, script.replace(/cp "\$template" "[^"]+";/, ""));
      await expect(
        client().setWebsites({ item: "NAS" }, [
          { label: "Remote", url: "https://new.example.com/" },
        ]),
      ).rejects.toThrow("did not verify the requested websites");
      expect(stored(mock.itemPath)).toEqual(item());
    });

    test("shows an item's websites and filters a list by address", async () => {
      installMockOp(item());
      const op = client();
      expect((await op.getItemFields({ item: "NAS" })).websites).toEqual(item().urls);
      writeFileSync(
        join(work, "list.json"),
        JSON.stringify([
          { id: "a", title: "NAS", urls: item().urls },
          { id: "b", title: "Other", urls: [{ href: "https://example.org/" }] },
          { id: "c", title: "Note" },
        ]),
      );
      const found = await op.listItems({}, { website: "NAS:5000" });
      expect(found.map((r) => r.id)).toEqual(["a"]);
      expect(found[0]?.websites).toEqual(item().urls);
      expect((await op.listItems()).every((r) => !("websites" in r))).toBe(true);
    });
  });

  test("writes a document only to a path Git ignores inside the repository", async () => {
    const mock = installMockOp({});
    execFileSync("git", ["init", "-q"], { cwd: work });
    writeFileSync(join(work, ".gitignore"), ".credentials/\n");
    const op = client();
    await expect(op.getDocument({ item: "Doc" }, join(work, "tracked.txt"))).rejects.toThrow(
      "tracked or not ignored",
    );
    expect(mock.calls()).toEqual([]);
    const out = join(work, ".credentials", "doc.txt");
    execFileSync("mkdir", ["-p", join(work, ".credentials")]);
    expect(await op.getDocument({ item: "Doc" }, out)).toEqual({ path: out });
    expect(readFileSync(out, "utf8")).toBe("document-body");
    const outside = join(tmpdir(), `harn-op-outside-${process.pid}.txt`);
    try {
      expect(await op.getDocument({ item: "Doc" }, outside)).toEqual({ path: outside });
    } finally {
      rmSync(outside, { force: true });
    }
  });

  test("refuses a tracked file even when an ignore rule matches it, and a '..'-named file inside", async () => {
    const mock = installMockOp({});
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, stdio: "ignore" });
    git("init", "-q");
    writeFileSync(join(work, ".gitignore"), "secrets/\n..secrets.env\n");
    execFileSync("mkdir", ["-p", join(work, "secrets")]);
    writeFileSync(join(work, "secrets", "tracked.env"), "x");
    git("add", "-f", "secrets/tracked.env");
    const op = client();
    await expect(
      op.getDocument({ item: "Doc" }, join(work, "secrets", "tracked.env")),
    ).rejects.toThrow("tracked or not ignored");
    writeFileSync(join(work, ".gitignore"), "secrets/\n");
    await expect(op.getDocument({ item: "Doc" }, join(work, "..secrets.env"))).rejects.toThrow(
      "tracked or not ignored",
    );
    expect(mock.calls()).toEqual([]);
  });

  test("follows symlinks: an outside alias into the repository is checked like the real path", async () => {
    const mock = installMockOp({});
    execFileSync("git", ["init", "-q"], { cwd: work });
    writeFileSync(join(work, "README.md"), "tracked");
    execFileSync("git", ["add", "README.md"], { cwd: work });
    const outside = mkdtempSync(join(tmpdir(), "harn-op-alias-"));
    try {
      symlinkSync(work, join(outside, "repo"));
      const op = client();
      await expect(
        op.getDocument({ item: "Doc" }, join(outside, "repo", "README.md")),
      ).rejects.toThrow("tracked or not ignored");
      await expect(
        op.getDocument({ item: "Doc" }, join(outside, "repo", "new-dir", "x.txt")),
      ).rejects.toThrow("tracked or not ignored");
      expect(mock.calls()).toEqual([]);
      expect(readFileSync(join(work, "README.md"), "utf8")).toBe("tracked");
    } finally {
      removeDir(outside);
    }
  });

  test("follows a dangling symlink into the repository and refuses a symlink loop", async () => {
    const mock = installMockOp({});
    execFileSync("git", ["init", "-q"], { cwd: work });
    const outside = mkdtempSync(join(tmpdir(), "harn-op-dangling-"));
    try {
      symlinkSync(join(work, "new-secret.env"), join(outside, "alias.env"));
      symlinkSync(join(outside, "loop-b"), join(outside, "loop-a"));
      symlinkSync(join(outside, "loop-a"), join(outside, "loop-b"));
      const op = client();
      await expect(op.getDocument({ item: "Doc" }, join(outside, "alias.env"))).rejects.toThrow(
        "tracked or not ignored",
      );
      await expect(op.getDocument({ item: "Doc" }, join(outside, "loop-a"))).rejects.toThrow(
        "too many symbolic links",
      );
      expect(mock.calls()).toEqual([]);
      expect(existsSync(join(work, "new-secret.env"))).toBe(false);
    } finally {
      removeDir(outside);
    }
  });

  test("interprets a relative link target against the link's physical folder", async () => {
    const mock = installMockOp({});
    execFileSync("git", ["init", "-q"], { cwd: work });
    execFileSync("mkdir", ["-p", join(work, "subdir")]);
    symlinkSync("../new-secret.env", join(work, "subdir", "secret.env"));
    const outside = mkdtempSync(join(tmpdir(), "harn-op-physical-"));
    try {
      symlinkSync(join(work, "subdir"), join(outside, "alias"));
      const op = client();
      await expect(
        op.getDocument({ item: "Doc" }, join(outside, "alias", "secret.env")),
      ).rejects.toThrow("new-secret.env is tracked or not ignored");
      expect(mock.calls()).toEqual([]);
      expect(existsSync(join(work, "new-secret.env"))).toBe(false);
    } finally {
      removeDir(outside);
    }
  });

  test.if(Boolean(whichSync("wslpath")))(
    "hands a Windows op.exe the checked destination as a Windows path",
    async () => {
      const log = join(work, "exe-calls.log");
      const exe = join(work, "op.exe");
      writeFileSync(exe, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${log}"\n`);
      chmodSync(exe, 0o700);
      process.env.OP_BIN = exe;
      execFileSync("git", ["init", "-q"], { cwd: work });
      writeFileSync(join(work, ".gitignore"), ".credentials/\n");
      execFileSync("mkdir", ["-p", join(work, ".credentials")]);
      const out = join(work, ".credentials", "doc.txt");
      await client().getDocument({ item: "Doc" }, out);
      const args = readFileSync(log, "utf8").trim().split("\n");
      const windowsPath = execFileSync("wslpath", ["-w", out], { encoding: "utf8" }).trim();
      expect(args[args.indexOf("--out-file") + 1]).toBe(windowsPath);
    },
  );

  test.if(Boolean(whichSync("wslpath")))(
    "never redirects a checked name with trailing spaces onto a tracked file",
    async () => {
      const log = join(work, "exe-calls.log");
      const exe = join(work, "op.exe");
      writeFileSync(exe, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${log}"\n`);
      chmodSync(exe, 0o700);
      process.env.OP_BIN = exe;
      execFileSync("git", ["init", "-q"], { cwd: work });
      writeFileSync(join(work, "AGENTS.md"), "tracked");
      writeFileSync(join(work, ".gitignore"), "AGENTS.md[ ]\n");
      execFileSync("git", ["add", "AGENTS.md", ".gitignore"], { cwd: work });
      const tracked = execFileSync("wslpath", ["-w", join(work, "AGENTS.md")], {
        encoding: "utf8",
      }).replace(/\r?\n$/, "");
      expect(tracked).toContain("AGENTS.md");
      await expect(client().getDocument({ item: "Doc" }, join(work, "AGENTS.md "))).rejects.toThrow(
        'Windows would alter the name "AGENTS.md "',
      );
      writeFileSync(join(work, ".gitignore"), "AGENTS.md[ ]\nsecrets./\n");
      await expect(
        client().getDocument({ item: "Doc" }, join(work, "secrets.", "x.txt")),
      ).rejects.toThrow('Windows would alter the name "secrets."');
      expect(existsSync(log)).toBe(false);
    },
  );

  test("a host may opt out of the ignored-output check", async () => {
    installMockOp({});
    execFileSync("git", ["init", "-q"], { cwd: work });
    const out = join(work, "tracked.txt");
    expect(await client({ requireIgnoredOutput: false }).getDocument({ item: "Doc" }, out)).toEqual(
      { path: out },
    );
  });

  test("uses the host helper resolver only through detectOp's platform rules", () => {
    delete process.env.OP_BIN;
    const op = client({ bridge: () => "/helper/op-helper.exe" });
    const detected = op.detectOp();
    if (process.platform === "darwin" || isWslRuntime())
      expect(detected).toBe("/helper/op-helper.exe");
    else expect(detected).not.toBe("/helper/op-helper.exe");
  });
});
