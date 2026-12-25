import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { createOpClient } from "./client.ts";
import {
  createDesktopEditor,
  type DesktopEditorConfig,
  DesktopEditorUnavailableError,
  type SdkItem,
} from "./desktop-editor.ts";

const ACCOUNT = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
let work = "";
let originalOpBin: string | undefined;

const login = (): SdkItem => ({
  id: "item-1",
  title: "NAS",
  category: "Login",
  vaultId: "vault-1",
  fields: [
    { id: "username", title: "username", fieldType: "Text", value: "admin" },
    { id: "password", title: "password", fieldType: "Concealed", value: "keep" },
    {
      id: "otp",
      title: "code",
      sectionId: "extra",
      fieldType: "Totp",
      value: "otpauth://totp/x?secret=ABC",
      details: { type: "Otp", content: { code: "123456" } },
    },
  ],
  sections: [{ id: "extra", title: "Extra" }],
  notes: "why",
  tags: ["home"],
  version: 4,
  websites: [
    { label: "Remote", url: "https://z.example.com/", autofillBehavior: "Never" },
    { label: "Local", url: "http://nas:5000/", autofillBehavior: "AnywhereOnWebsite" },
  ],
});

/** Stands in for the 1Password app: one stored item, and a log of the messages. */
function mockApp(item: SdkItem) {
  const app = {
    item,
    kinds: [] as string[],
    /** Replies to use before answering normally: an error payload, or a connector failure. */
    failures: [] as Array<string | Error>,
    alter: (saved: SdkItem) => saved,
    async send(message: string): Promise<string> {
      const { kind, account_name, payload } = JSON.parse(message);
      const body = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
      const call = body.invocation?.parameters;
      app.kinds.push(call?.name ?? kind);
      expect(account_name).toBe(ACCOUNT);
      const failure = app.failures.shift();
      if (failure instanceof Error) throw failure;
      const answer = (success: boolean, text: string) =>
        JSON.stringify({ success, payload: [...Buffer.from(text, "utf8")] });
      if (failure !== undefined) return answer(false, failure);
      if (kind === "init_client") return answer(true, "7");
      expect(body.invocation.clientId).toBe(7);
      if (call.name === "ItemsPut") app.item = app.alter(structuredClone(call.parameters.item));
      return answer(true, JSON.stringify(app.item));
    },
  };
  return app;
}

function installMockOp(category = "LOGIN"): () => string[] {
  const log = join(work, "calls.log");
  const item = {
    id: "item-1",
    title: "NAS",
    category,
    vault: { id: "vault-1" },
    fields: [{ id: "username", label: "username", type: "STRING", value: "admin" }],
    urls: [{ label: "Remote", href: "https://z.example.com/" }],
  };
  writeFileSync(join(work, "item.json"), JSON.stringify(item));
  const path = join(work, "mock-op.sh");
  writeFileSync(
    path,
    `#!/usr/bin/env bash
printf '%s\\n' "$1 $2" >> "${log}"
for arg in "$@"; do case "$arg" in --template=*) cp "\${arg#--template=}" "${work}/item.json" ;; esac; done
cat "${work}/item.json"
`,
  );
  chmodSync(path, 0o700);
  process.env.OP_BIN = path;
  return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
}

function client(send: DesktopEditorConfig["send"], timeoutMs?: number) {
  return createOpClient({
    binName: "harn",
    repoRoot: work,
    writes: "allowed",
    editDirPrefix: "harn-op-editor-test-",
    defaultAccount: ACCOUNT,
    onLabelDrift: () => {},
    editor: createDesktopEditor({
      send,
      integrationName: "Test",
      integrationVersion: "v1",
      timeoutMs,
    }),
  });
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "harn-op-editor-"));
  originalOpBin = process.env.OP_BIN;
});
afterEach(() => {
  if (originalOpBin === undefined) delete process.env.OP_BIN;
  else process.env.OP_BIN = originalOpBin;
  removeDir(work);
});

const t = { item: "NAS" };

describe.skipIf(process.platform === "win32")("login edits through the 1Password app", () => {
  test("changes one website and leaves order, autofill, fields, tags and notes alone", async () => {
    const calls = installMockOp();
    const app = mockApp(login());
    const result = await client(app.send).setWebsites(t, [
      { label: "Remote", url: "https://new.example.com/" },
    ]);
    const expected = login();
    (expected.websites[0] as { url: string }).url = "https://new.example.com/";
    expect(app.item).toEqual(expected);
    expect(result.websites.map((site) => site.label)).toEqual(["Remote", "Local"]);
    expect(calls()).toEqual(["item get"]);
  });

  test("puts the named websites first and keeps the rest in place", async () => {
    installMockOp();
    const app = mockApp(login());
    const op = client(app.send);
    await op.setWebsites(t, [], { order: ["Local"] });
    expect(app.item.websites.map((site) => site.label)).toEqual(["Local", "Remote"]);
    await op.setWebsites(t, [], { order: ["Local"] });
    expect(app.kinds.filter((kind) => kind === "ItemsPut")).toHaveLength(1);
    await expect(op.setWebsites(t, [], { order: ["Missing"] })).rejects.toThrow(
      "website not found on item: Missing",
    );
  });

  test("sets, adds, renames and deletes fields, and connects once", async () => {
    installMockOp();
    const app = mockApp(login());
    const op = client(app.send);
    await op.setField(t, "username", "root");
    await op.setField(t, "pin", "1234", { create: true, type: "concealed" });
    await op.setTitle(t, "NAS 2");
    await op.deleteField(t, "code");
    expect(app.item.title).toBe("NAS 2");
    expect(app.item.fields.map((f) => [f.title, f.fieldType, f.value])).toEqual([
      ["username", "Text", "root"],
      ["password", "Concealed", "keep"],
      ["pin", "Concealed", "1234"],
    ]);
    expect(app.kinds.filter((kind) => kind === "init_client")).toHaveLength(1);
    await expect(op.deleteField(t, "password")).rejects.toThrow("built-in field");
  });

  test("a dry run saves nothing", async () => {
    installMockOp();
    const app = mockApp(login());
    await client(app.send).setWebsites(t, [{ label: "Local", url: "http://nas:5001/" }], {
      dryRun: true,
    });
    expect(app.item).toEqual(login());
    expect(app.kinds).not.toContain("ItemsPut");
  });

  test("reports a save that lost something", async () => {
    installMockOp();
    const app = mockApp(login());
    app.alter = (saved) => ({ ...saved, websites: saved.websites.slice(0, 1) });
    await expect(client(app.send).setTitle(t, "NAS 2")).rejects.toThrow(
      "the websites did not come back as sent",
    );
  });

  test("a save that never answers is reported as unknown, never as safe to repeat", async () => {
    installMockOp();
    const app = mockApp(login());
    const hanging = client(
      (message) =>
        app.kinds.includes("ItemsGet") ? new Promise<string>(() => {}) : app.send(message),
      50,
    );
    await expect(hanging.setTitle(t, "X")).rejects.toThrow(
      /did not confirm the save.*read the item before running the command again/,
    );
    const dropped = mockApp(login());
    let puts = 0;
    const op = client(async (message) => {
      const reply = await dropped.send(message);
      if (dropped.kinds.at(-1) !== "ItemsPut") return reply;
      puts += 1;
      throw new Error("the daemon stopped");
    });
    await expect(op.setTitle(t, "X")).rejects.toThrow("did not confirm the save");
    expect(puts).toBe(1);
  });

  test("notices a lost duplicate, a changed type, a stale title and a lost file or tag", async () => {
    installMockOp();
    const item = login();
    for (const sectionId of [undefined, "extra"])
      item.fields.push({
        id: `pin-${sectionId}`,
        title: "PIN",
        fieldType: "Concealed",
        value: "1",
        ...(sectionId ? { sectionId } : {}),
      });
    item.files = [{ attributes: { id: "f1" } }];
    const cases: Array<[(saved: SdkItem) => SdkItem, string]> = [
      [(saved) => ({ ...saved, fields: saved.fields.slice(0, -1) }), "field 'PIN'"],
      [
        (saved) => ({
          ...saved,
          fields: saved.fields.map((f) => (f.title === "PIN" ? { ...f, fieldType: "Text" } : f)),
        }),
        "field 'PIN'",
      ],
      [
        (saved) => ({
          ...saved,
          fields: saved.fields.map((f) => (f.id === "password" ? { ...f, id: "other" } : f)),
        }),
        "field 'password'",
      ],
      [(saved) => ({ ...saved, title: "NAS" }), "the title"],
      [(saved) => ({ ...saved, files: [] }), "the attached files"],
      [(saved) => ({ ...saved, tags: [] }), "the tags"],
    ];
    for (const [alter, lost] of cases) {
      const app = mockApp(structuredClone(item));
      app.alter = alter;
      await expect(client(app.send).setTitle(t, "NAS 2")).rejects.toThrow(
        `${lost} did not come back as sent`,
      );
    }
  });

  test("clears notes and a missing username, and refuses to conceal notes", async () => {
    installMockOp();
    const app = mockApp(login());
    app.item.fields.shift();
    const op = client(app.send);
    await op.setField(t, "notesPlain", "");
    await op.setField(t, "username", "");
    expect(app.item.notes).toBe("");
    await expect(op.setField(t, "notesPlain", "secret", { type: "concealed" })).rejects.toThrow(
      "always plain text",
    );
    expect(app.item.notes).toBe("");
  });

  test("masks a field made with the password type, or made plain", async () => {
    installMockOp();
    const op = client(mockApp(login()).send);
    const made = await op.setField(t, "pin", "1234", { create: true, type: "password" });
    expect(made.concealed).toBe(true);
    expect((await op.setField(t, "pin", "5", { type: "text" })).concealed).toBe(true);
  });

  test("a copied item keeps its fields' IDs and details", async () => {
    const app = mockApp(login());
    const editor = createDesktopEditor({
      send: app.send,
      integrationName: "Test",
      integrationVersion: "v1",
    });
    const edit = await editor.open({ accountId: ACCOUNT, vaultId: "vault-1", itemId: "item-1" });
    await edit.save({ ...structuredClone(edit.item), title: "NAS 2" });
    expect(app.item).toEqual({ ...login(), title: "NAS 2" });
  });

  test("refuses an item op gave no category for, since it may be a login", async () => {
    const calls = installMockOp("");
    const app = mockApp(login());
    await expect(client(app.send).setTitle(t, "X")).rejects.toThrow("it may be a login");
    expect(calls()).toEqual(["item get"]);
  });

  test("a website given without an autofill setting keeps the stored one", async () => {
    const app = mockApp(login());
    const editor = createDesktopEditor({
      send: app.send,
      integrationName: "Test",
      integrationVersion: "v1",
    });
    const open = () => editor.open({ accountId: ACCOUNT, vaultId: "vault-1", itemId: "item-1" });
    const edit = await open();
    const urls = [
      { label: "Remote", href: "https://new.example.com/" },
      { label: "New", href: "https://n.example.com/" },
    ];
    await edit.save({ ...edit.item, urls });
    expect(app.item.websites.map((s) => s.autofillBehavior)).toEqual([
      "Never",
      "AnywhereOnWebsite",
    ]);
    const twins = await open();
    twins.item.urls = (twins.item.urls ?? []).map((site) => ({ ...site, label: "Same" }));
    await twins.save(twins.item);
    const last = await open();
    await expect(
      last.save({ ...last.item, urls: [{ label: "Same", href: "https://other.example.com/" }] }),
    ).rejects.toThrow("cannot tell which autofill setting");
  });

  test("an unreadable reply to a save is reported as unknown", async () => {
    installMockOp();
    for (const text of ["", "{}", '{"title":"X","fields":[null],"sections":[],"websites":[]}']) {
      const app = mockApp(login());
      const op = client(async (message) => {
        const reply = await app.send(message);
        return app.kinds.at(-1) === "ItemsPut"
          ? JSON.stringify({ success: true, payload: [...Buffer.from(text)] })
          : reply;
      });
      await expect(op.setTitle(t, "X")).rejects.toThrow("did not confirm the save");
    }
  });

  test("connects again once when 1Password ended the session", async () => {
    installMockOp();
    const app = mockApp(login());
    const op = client(app.send);
    await op.setTitle(t, "A");
    app.failures.push('{"name":"DesktopSessionExpired","message":"expired"}');
    await op.setTitle(t, "B");
    expect(app.item.title).toBe("B");
    expect(app.kinds.filter((kind) => kind === "init_client")).toHaveLength(2);
  });

  test("refuses to use op when the app cannot be reached, unless told to", async () => {
    const calls = installMockOp();
    const op = client(async () => {
      throw new DesktopEditorUnavailableError("no helper here");
    });
    await expect(op.setTitle(t, "X")).rejects.toThrow(/no helper here.*--allow-passkey-loss/);
    expect(calls()).toEqual(["item get"]);
    await op.setTitle({ ...t, allowPasskeyLoss: true }, "X");
    expect(calls()).toContain("item edit");
  });

  test("other kinds of item are still edited through op", async () => {
    const calls = installMockOp("SECURE_NOTE");
    const app = mockApp(login());
    await client(app.send).setTitle(t, "X");
    expect(app.kinds).toEqual([]);
    expect(calls()).toContain("item edit");
  });

  test("says what to do when the prompt is denied, unanswered, or the setting is off", async () => {
    installMockOp();
    const app = mockApp(login());
    app.failures.push("Denied authorization for SDK client");
    await expect(client(app.send).setTitle(t, "X")).rejects.toThrow("approve the prompt");
    const off = process.platform === "darwin" ? -3 : -2;
    app.failures.push(new Error(`1Password connector code ${off}`));
    await expect(client(app.send).setTitle(t, "X")).rejects.toThrow("Integrate with other apps");
    let stopped = false;
    const silent = client(
      (_, signal) =>
        new Promise(() => {
          signal.addEventListener("abort", () => {
            stopped = true;
          });
        }),
      20,
    );
    await expect(silent.setTitle(t, "X")).rejects.toThrow("nothing was changed: no answer");
    expect(stopped).toBe(true);
  });
});
