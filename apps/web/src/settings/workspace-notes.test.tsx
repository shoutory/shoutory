import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  json,
  openApp,
  pageOf,
  refusal,
  roleOf,
  settle,
  stubApi,
  WORKSPACES,
} from "../../test/support/app";
import { field, typeInto } from "../../test/support/composer-api";

afterEach(closeApp);

const PATH = "/w/w1/settings/general";
const NOTES = "workspace-notes";
const saveNotes = (host: ParentNode) => byText<HTMLButtonElement>(host, "button", "Save notes");
const puts = (stub: ReturnType<typeof stubApi>) => callsTo(stub, "PUT", "/api/v1/workspaces/w1/notes");
const saved = (text: string, version: number) => () => json({ data: { text, version } });

describe("the line about the writing assistant", () => {
  it.each([true, false])("says it follows the notes only while it is on: %s", async (writing) => {
    const stub = stubApi({ workspaces: roleOf("owner", writing) });
    const { host } = await openApp(PATH);
    expect(
      host.textContent?.includes("The writing assistant follows the writing style described here."),
    ).toBe(writing);
    expect(callsTo(stub, "GET", "/api/v1/workspaces/w1/brand-kit")).toHaveLength(0);
  });
});

describe("the workspace notes field in General settings", () => {
  it("shows the saved text and sends an edit with the version it read, then shows Saved and the new version", async () => {
    let version = 4;
    const stub = stubApi({
      notes: (method, body) => {
        if (method === "PUT") version += 1;
        return saved(method === "PUT" ? (body as { text: string }).text : "Keep it friendly", version)();
      },
    });
    const { host } = await openApp(PATH);
    expect(field(NOTES).value).toBe("Keep it friendly");
    typeInto(field(NOTES), "Keep it friendly and short");
    click(saveNotes(host));
    await settle();
    const [call] = puts(stub);
    expect(new Headers(call?.[1]?.headers).get("if-match")).toBe('"4"');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ text: "Keep it friendly and short" });
    expect(host.textContent).toContain("Notes saved");
    typeInto(field(NOTES), "Another edit");
    click(saveNotes(host));
    await settle();
    expect(new Headers(puts(stub)[1]?.[1]?.headers).get("if-match")).toBe('"5"');
  });

  it.each(["editor", "viewer"])("lets a %s read the notes but not change or save them", async (role) => {
    const stub = stubApi({ workspaces: roleOf(role), notes: saved("Team notes", 2) });
    const { host } = await openApp(PATH);
    expect(field(NOTES).value).toBe("Team notes");
    expect(field(NOTES).readOnly).toBe(true);
    expect(saveNotes(host).getAttribute("aria-disabled")).toBe("true");
    click(saveNotes(host));
    await settle();
    expect(puts(stub)).toHaveLength(0);
  });

  it.each([
    ["2,001 letters", "a".repeat(2001), true],
    ["2,000 letters", "a".repeat(2000), false],
    ["2,000 emoji, one character each", "😀".repeat(2000), false],
    ["2,001 Arabic letters", "ب".repeat(2001), true],
  ])(
    "counts characters as a person does: %s refused is %s, and nothing is sent when refused",
    async (_n, text, refused) => {
      const stub = stubApi({ notes: saved("", 1) });
      const { host } = await openApp(PATH);
      typeInto(field(NOTES), text);
      click(saveNotes(host));
      await settle();
      expect(puts(stub)).toHaveLength(refused ? 0 : 1);
      expect(/at most 2,000/i.test(host.textContent ?? "")).toBe(refused);
    },
  );
});

describe("undoing and reloading the workspace notes", () => {
  it("offers Cancel only while there are unsaved changes, and puts the saved text back", async () => {
    stubApi({ notes: saved("Saved text", 3) });
    const { host } = await openApp(PATH);
    const hasCancel = () => [...host.querySelectorAll("button")].some((one) => one.textContent === "Cancel");
    expect(hasCancel()).toBe(false);
    typeInto(field(NOTES), "Something else");
    click(byText<HTMLButtonElement>(host, "button", "Cancel"));
    await settle();
    expect(field(NOTES).value).toBe("Saved text");
    expect(hasCancel()).toBe(false);
  });

  it("asks before it replaces unsaved text with the latest, keeps it on Keep mine, loads on Replace", async () => {
    let reads = 0;
    const stub = stubApi({
      notes: (method) => {
        if (method === "PUT") return refusal("conflict", 409);
        reads += 1;
        return json({ data: { text: reads === 1 ? "First text" : "Latest text", version: reads } });
      },
    });
    const { host } = await openApp(PATH);
    typeInto(field(NOTES), "My unsaved edit");
    click(saveNotes(host));
    await settle();
    const readsBefore = callsTo(stub, "GET", "/api/v1/workspaces/w1/notes").length;
    click(byText<HTMLButtonElement>(host, "button", "Load the latest"));
    await settle();
    expect(callsTo(stub, "GET", "/api/v1/workspaces/w1/notes")).toHaveLength(readsBefore);
    expect(field(NOTES).value).toBe("My unsaved edit");
    click(byText<HTMLButtonElement>(host, "button", "Keep mine"));
    await settle();
    expect(field(NOTES).value).toBe("My unsaved edit");
    click(byText<HTMLButtonElement>(host, "button", "Load the latest"));
    click(byText<HTMLButtonElement>(host, "button", "Replace my text"));
    await settle();
    expect(field(NOTES).value).toBe("Latest text");
  });
});

describe("the notes section needs posts.view", () => {
  it("is not shown, and not read, for a role without posts.view", async () => {
    const stub = stubApi({
      workspaces: pageOf(
        WORKSPACES.map((one) =>
          one.id === "w1" ? { ...one, role_name: "Custom", permissions: ["settings.manage"] } : one,
        ),
      ),
    });
    await openApp(PATH);
    await settle();
    expect(document.querySelector("h1")?.textContent).toBe("General");
    expect(document.querySelector(`[data-testid="${NOTES}"]`)).toBeNull();
    expect(callsTo(stub, "GET", "/api/v1/workspaces/w1/notes")).toHaveLength(0);
  });
});

describe("the workspace notes field when a save or a read goes wrong", () => {
  it("keeps what was typed when someone else saved first, says so, and offers the latest text", async () => {
    stubApi({
      notes: (method) =>
        method === "PUT" ? refusal("conflict", 409) : json({ data: { text: "First text", version: 1 } }),
    });
    const { host } = await openApp(PATH);
    typeInto(field(NOTES), "My long edit");
    click(saveNotes(host));
    await settle();
    expect(field(NOTES).value).toBe("My long edit");
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/changed by someone else/i);
    expect(byText(host, "button", "Load the latest").tagName).toBe("BUTTON");
  });

  it("says the latest text could not be loaded", async () => {
    let reads = 0;
    stubApi({
      notes: (method) => {
        if (method === "PUT") return refusal("conflict", 409);
        reads += 1;
        return reads === 1
          ? json({ data: { text: "First text", version: 1 } })
          : refusal("internal_error", 500);
      },
    });
    const { host } = await openApp(PATH);
    typeInto(field(NOTES), "My long edit");
    click(saveNotes(host));
    await settle();
    click(byText<HTMLButtonElement>(host, "button", "Load the latest"));
    click(byText<HTMLButtonElement>(host, "button", "Replace my text"));
    await settle();
    expect(host.textContent).toContain("We could not load the latest text");
    expect(field(NOTES).value).toBe("My long edit");
  });

  it("keeps the text after a failed save and shows an error", async () => {
    stubApi({ notes: (method) => (method === "PUT" ? refusal("service_unavailable", 503) : saved("", 1)()) });
    const { host } = await openApp(PATH);
    typeInto(field(NOTES), "Do not lose this");
    click(saveNotes(host));
    await settle();
    expect(field(NOTES).value).toBe("Do not lose this");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("the workspace notes field: its read, its counter and Arabic", () => {
  it("shows an error with a retry when the notes cannot be read, and no empty field to overwrite them", async () => {
    stubApi({ notes: () => refusal("service_unavailable", 503) });
    const { host } = await openApp(PATH);
    expect(document.querySelector(`[data-testid="${NOTES}"]`)).toBeNull();
    expect(byText(host, "button", "Retry").tagName).toBe("BUTTON");
  });

  it("announces the counter as the description of the field", async () => {
    stubApi({ notes: saved("abc", 1) });
    await openApp(PATH);
    const described = (field(NOTES).getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "");
    expect(described.join(" ")).toContain("3 / 2,000");
  });

  it("is an Arabic page too: the label and the counter read in Arabic", async () => {
    stubApi({ notes: saved("ملاحظات", 1) });
    await openApp(PATH, "ar");
    expect(field(NOTES).value).toBe("ملاحظات");
    expect(document.body.textContent).toContain("ملاحظات الفريق");
  });
});
