/**
 * Login edits through the 1Password app's own connector, for the things
 * `op item edit` loses. `op` replaces the whole item with the JSON it was
 * given, and that JSON has no passkey and no autofill settings, so an edit
 * deletes the passkey (while 1Password still lists it), resets every
 * website's autofill behavior, and reorders the websites. The connector
 * updates the stored item instead: measured on a login holding a passkey,
 * sign-in still worked after its edit and failed after the same edit through
 * `op`.
 *
 * The connector is what 1Password's SDKs use, and the two calls here
 * (`ItemsGet`, `ItemsPut`) are the ones its published SDK sources make. The
 * toolkit speaks them directly instead of loading an SDK, because 1Password
 * approves the process that holds the connector: loaded in a short-lived
 * command, every command would ask for a fingerprint again. The host sends
 * the messages through a process that stays running.
 *
 * What the connector does not report, this cannot either: whether a login has
 * a passkey (so the client refuses to fall back to `op`), and which website is
 * the primary one. Changing the primary website's address leaves none marked.
 */

import { randomBytes } from "node:crypto";
import { arch, platform } from "node:os";
import type { OpField, OpItem, OpSection, OpWebsite } from "./types.ts";

interface SdkField {
  id: string;
  title: string;
  sectionId?: string;
  fieldType: string;
  value: string;
  details?: unknown;
}

interface SdkWebsite {
  url: string;
  label: string;
  autofillBehavior: string;
}

export interface SdkItem {
  id: string;
  title: string;
  category: string;
  vaultId: string;
  fields: SdkField[];
  sections: Array<{ id: string; title: string }>;
  notes: string;
  websites: SdkWebsite[];
  [k: string]: unknown;
}

export interface DesktopEditorConfig {
  /**
   * Passes one JSON message to the 1Password app's connector and returns its
   * JSON reply. Throws DesktopEditorUnavailableError when this computer has no
   * way to do that.
   */
  send: (message: string, signal: AbortSignal) => Promise<string>;
  /** Shown by 1Password when it asks the person to approve the connection. */
  integrationName: string;
  integrationVersion: string;
  /** How long to wait for the person to approve. Default two minutes. */
  timeoutMs?: number;
}

/** The connector cannot be used on this computer as it is set up now. */
export class DesktopEditorUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopEditorUnavailableError";
  }
}

/** One item opened for editing. `save` takes the item with the caller's changes. */
export interface OpItemEdit {
  item: OpItem;
  /** Whether a save stores websites in the order given. */
  keepsWebsiteOrder: boolean;
  save(next: OpItem, dryRun?: boolean): Promise<OpItem>;
}

export interface DesktopEditor {
  open(t: { accountId: string; vaultId: string; itemId: string }): Promise<OpItemEdit>;
}

/** SDK field type and the name `op` uses for it. */
const FIELD_TYPES: Array<[sdk: string, op: string]> = [
  ["Text", "STRING"],
  ["Concealed", "CONCEALED"],
  ["Totp", "OTP"],
  ["Url", "URL"],
  ["Email", "EMAIL"],
  ["Phone", "PHONE"],
  ["Date", "DATE"],
  ["MonthYear", "MONTH_YEAR"],
  ["CreditCardType", "CREDIT_CARD_TYPE"],
  ["CreditCardNumber", "CREDIT_CARD_NUMBER"],
  ["Reference", "REFERENCE"],
  ["SshKey", "SSHKEY"],
  ["Menu", "MENU"],
  ["Address", "ADDRESS"],
];

function opType(sdkType: string): string {
  return FIELD_TYPES.find(([sdk]) => sdk === sdkType)?.[1] ?? sdkType.toUpperCase();
}

function sdkType(type: string | undefined): string {
  const wanted = (type ?? "STRING").toUpperCase();
  if (wanted === "TEXT") return "Text";
  if (wanted === "PASSWORD") return "Concealed";
  const found = FIELD_TYPES.find(([, op]) => op === wanted)?.[0];
  if (!found) throw new Error(`unsupported field type: ${type}`);
  return found;
}

/** The built-in fields `op` always shows on a login, present or not. */
const BUILT_IN = [
  { id: "username", label: "username", type: "STRING", purpose: "USERNAME" },
  { id: "password", label: "password", type: "CONCEALED", purpose: "PASSWORD" },
];
const NOTES = { id: "notesPlain", label: "notesPlain", type: "STRING", purpose: "NOTES" };

/** The SDK item in `op`'s shape, with the stored field behind each shown one. */
function toOpItem(raw: SdkItem): { item: OpItem; source: Map<OpField, SdkField> } {
  const source = new Map<OpField, SdkField>();
  const sections: OpSection[] = raw.sections.map((s) => ({ id: s.id, label: s.title }));
  const fields: OpField[] = raw.fields.map((stored) => {
    const section = stored.sectionId ? sections.find((s) => s.id === stored.sectionId) : undefined;
    const purpose = BUILT_IN.find((b) => b.id === stored.id)?.purpose;
    const field: OpField = {
      id: stored.id,
      label: stored.title,
      type: opType(stored.fieldType),
      value: stored.value,
      ...(purpose ? { purpose } : {}),
      ...(section ? { section } : {}),
    };
    source.set(field, stored);
    return field;
  });
  for (const field of BUILT_IN) {
    if (!raw.fields.some((stored) => stored.id === field.id)) fields.push({ ...field });
  }
  fields.push({ ...NOTES, value: raw.notes ?? "" });
  const urls: OpWebsite[] = raw.websites.map((site) => ({
    ...(site.label ? { label: site.label } : {}),
    href: site.url,
    autofill: site.autofillBehavior,
  }));
  return {
    item: {
      id: raw.id,
      title: raw.title,
      category: raw.category.toUpperCase(),
      vault: { id: raw.vaultId },
      fields,
      sections,
      ...(urls.length ? { urls } : {}),
    },
    source,
  };
}

/** The stored item with the caller's changes applied and everything else as it was. */
function applyChanges(raw: SdkItem, next: OpItem, source: Map<OpField, SdkField>): SdkItem {
  const kept = new Set<SdkField>();
  const fields: SdkField[] = [];
  let notes: string | undefined;
  for (const field of next.fields ?? []) {
    // A caller that copied the fields still means the stored ones, by ID.
    const stored =
      source.get(field) ?? raw.fields.find((f) => f.id && f.id === field.id && !kept.has(f));
    if (stored) {
      kept.add(stored);
      const value = field.value ?? "";
      const updated: SdkField = {
        ...stored,
        title: field.label ?? stored.title,
        value,
        ...(field.type === opType(stored.fieldType) ? {} : { fieldType: sdkType(field.type) }),
        ...(field.section?.id ? { sectionId: field.section.id } : {}),
      };
      // Details are computed from the value (a one-time code, a key's fingerprint).
      if (value !== stored.value || updated.fieldType !== stored.fieldType) delete updated.details;
      fields.push(updated);
    } else if (field.purpose === "NOTES") {
      if (sdkType(field.type) !== "Text" || field.section) {
        throw new Error(
          "a login's notes are always plain text outside any section; store a secret in a field of its own",
        );
      }
      notes = field.value ?? "";
    } else if (!field.purpose || field.value) {
      fields.push({
        id: field.purpose && field.id ? field.id : randomBytes(13).toString("hex"),
        title: field.label ?? "",
        fieldType: sdkType(field.type),
        value: field.value ?? "",
        ...(field.section?.id ? { sectionId: field.section.id } : {}),
      });
    }
  }
  const removedBuiltIn =
    notes === undefined
      ? NOTES.label
      : raw.fields.find((f) => !kept.has(f) && BUILT_IN.some((b) => b.id === f.id))?.title;
  if (removedBuiltIn) {
    throw new Error(
      `'${removedBuiltIn}' is a built-in field and cannot be deleted; set it to an empty value`,
    );
  }
  return {
    ...raw,
    title: next.title ?? raw.title,
    notes: notes ?? raw.notes,
    fields,
    sections: (next.sections ?? []).map((s) => ({ id: s.id ?? "", title: s.label ?? "" })),
    websites: (next.urls ?? []).map((site) => ({
      url: site.href,
      label: site.label ?? "",
      autofillBehavior: site.autofill ?? storedAutofill(raw, site),
    })),
  };
}

/** The autofill setting of a website given without one: its stored setting, or the default for a new one. */
function storedAutofill(raw: SdkItem, site: OpWebsite): string {
  const same = raw.websites.filter((s) => s.url === site.href);
  const matches = same.length ? same : raw.websites.filter((s) => s.label === (site.label ?? ""));
  const settings = new Set(matches.map((s) => s.autofillBehavior));
  if (settings.size > 1) {
    throw new Error(`cannot tell which autofill setting website '${site.label ?? ""}' has`);
  }
  return [...settings][0] ?? "AnywhereOnWebsite";
}

/** What the saved item lost or changed compared with what was sent, or null. */
function describeLoss(sent: SdkItem, saved: SdkItem): string | null {
  if (sent.title !== saved.title) return "the title";
  const key = (item: SdkItem, field: SdkField) =>
    JSON.stringify([
      // 1Password may give a new field another ID, but a built-in one is known by its ID.
      BUILT_IN.some((b) => b.id === field.id) ? field.id : "",
      field.title,
      field.fieldType,
      field.value,
      item.sections.find((s) => s.id === field.sectionId)?.title ?? "",
    ]);
  const returned = saved.fields.map((field) => key(saved, field));
  for (const field of sent.fields) {
    const match = returned.indexOf(key(sent, field));
    if (match < 0) return `field '${field.title}'`;
    returned.splice(match, 1);
  }
  const list = (item: SdkItem, name: string) => (item[name] as unknown[] | undefined) ?? [];
  if (list(sent, "files").length !== list(saved, "files").length) return "the attached files";
  if (JSON.stringify(list(sent, "tags")) !== JSON.stringify(list(saved, "tags"))) return "the tags";
  const sites = (item: SdkItem) =>
    JSON.stringify(item.websites.map((s) => [s.label, s.url, s.autofillBehavior]));
  if (sites(sent) !== sites(saved)) return "the websites";
  return sent.notes === saved.notes ? null : "the notes";
}

function explain(error: unknown): Error {
  if (error instanceof DesktopEditorUnavailableError) return error;
  const message = error instanceof Error ? error.message : String(error);
  // The app's connector returns a bare number: -3 on macOS and -2 elsewhere
  // mean the app is not accepting connections.
  const code = message.match(/connector code (-\d+)/)?.[1];
  if (code && code === (process.platform === "darwin" ? "-3" : "-2")) {
    return new DesktopEditorUnavailableError(
      "the 1Password app is not accepting connections from other programs; open 1Password and turn on Settings > Developer > Integrate with other apps",
    );
  }
  if (/1Password app not found/i.test(message)) {
    return new DesktopEditorUnavailableError("the 1Password app was not found on this computer");
  }
  if (/Denied authorization/i.test(message)) {
    return new Error(
      "1Password denied the connection. Unlock the app, run the command again, and approve the prompt",
    );
  }
  return new Error(`1Password app: ${message}`);
}

function unconfirmed(reason: string): string {
  return `1Password did not confirm the save (${reason}). It may have saved the change anyway: read the item before running the command again`;
}

/** The connector's format these messages follow (1Password SDK 0.6.0). */
const SDK_BUILD = "0060001";

class SessionExpired extends Error {}

/** No reply came back, so the app may or may not have acted on the message. */
class NoReply extends Error {}

/** Bind the editor to one host's connector and integration name. */
export function createDesktopEditor(config: DesktopEditorConfig): DesktopEditor {
  const clients = new Map<string, number>();
  const timeoutMs = config.timeoutMs ?? 120_000;

  async function message(accountId: string, kind: string, body: unknown): Promise<string> {
    const request = JSON.stringify({
      kind,
      account_name: accountId,
      payload: Buffer.from(JSON.stringify(body), "utf8").toString("base64"),
    });
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new NoReply(`no answer from 1Password in ${Math.round(timeoutMs / 1000)} seconds`));
        abort.abort();
      }, timeoutMs);
    });
    let reply: { success?: boolean; payload?: number[] };
    try {
      reply = JSON.parse(await Promise.race([config.send(request, abort.signal), expiry]));
    } catch (error) {
      const known = explain(error);
      if (known instanceof DesktopEditorUnavailableError) throw known;
      throw new NoReply(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }
    const text = Buffer.from(reply.payload ?? []).toString("utf8");
    if (reply.success) return text;
    let failure: { name?: string; message?: string } = {};
    try {
      failure = JSON.parse(text);
    } catch {
      // Some failures are a plain sentence.
    }
    if (failure.name === "DesktopSessionExpired") throw new SessionExpired(failure.message);
    throw new Error(failure.message ?? (text || "the request failed without a reason"));
  }

  async function connect(accountId: string): Promise<number> {
    const reply = await message(accountId, "init_client", {
      serviceAccountToken: "",
      accountName: accountId,
      programmingLanguage: "JS",
      sdkVersion: SDK_BUILD,
      integrationName: config.integrationName,
      integrationVersion: config.integrationVersion,
      requestLibraryName: "Fetch API",
      requestLibraryVersion: "Fetch API",
      os: platform(),
      osVersion: "0.0.0",
      architecture: arch(),
    });
    const id = Number.parseInt(reply, 10);
    if (!Number.isInteger(id)) throw new Error("the connection reply had no client number");
    clients.set(accountId, id);
    return id;
  }

  async function call(accountId: string, name: string, parameters: unknown): Promise<SdkItem> {
    const invoke = async (clientId: number) => {
      const reply = await message(accountId, "invoke", {
        invocation: { clientId, parameters: { name, parameters } },
      });
      try {
        const item = JSON.parse(reply) as SdkItem;
        for (const part of [item.fields, item.sections, item.websites]) {
          if (!Array.isArray(part)) throw new Error("incomplete item");
        }
        return item;
      } catch {
        throw new NoReply("its reply was not a readable item");
      }
    };
    try {
      try {
        return await invoke(clients.get(accountId) ?? (await connect(accountId)));
      } catch (error) {
        // 1Password refused the request without acting on it, so repeating it is safe.
        if (!(error instanceof SessionExpired)) throw error;
        return await invoke(await connect(accountId));
      }
    } catch (error) {
      if (error instanceof NoReply) {
        throw new Error(
          name === "ItemsPut"
            ? unconfirmed(error.message)
            : `nothing was changed: ${error.message}. Unlock 1Password, approve its prompt, and run the command again`,
        );
      }
      throw explain(error);
    }
  }

  return {
    async open({ accountId, vaultId, itemId }) {
      const raw = await call(accountId, "ItemsGet", { vault_id: vaultId, item_id: itemId });
      const { item, source } = toOpItem(raw);
      return {
        item,
        keepsWebsiteOrder: true,
        async save(next, dryRun = false) {
          const sent = applyChanges(raw, next, source);
          // The connector has no preview, so a dry run shows what would be sent.
          if (dryRun) return toOpItem(sent).item;
          const saved = await call(accountId, "ItemsPut", { item: sent });
          let loss: string | null;
          let result: OpItem;
          try {
            loss = describeLoss(sent, saved);
            result = toOpItem(saved).item;
          } catch {
            throw new Error(unconfirmed("its reply was not a readable item"));
          }
          if (loss) {
            throw new Error(
              `1Password saved the item but ${loss} did not come back as sent; compare it with the previous version in the item's history`,
            );
          }
          return result;
        },
      };
    },
  };
}
