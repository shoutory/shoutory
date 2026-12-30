import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  roleOf,
  settle,
  stubApi,
} from "../../../../test/support/app";
import { field, typeInto } from "../../../../test/support/composer-api";

// The words to avoid on the agent settings: everyone who reads the workspace sees them, a person who manages settings
// changes them, and nothing is there while the writing features are off.
afterEach(closeApp);

const PATH = "/w/w1/settings/agents";
const KIT = "/api/v1/workspaces/w1/brand-kit";

type Stored = { banned_words: string[]; version: number };

function stubKit(
  role: string,
  first: Partial<Stored> = {},
  put?: () => Response | Promise<Response>,
  writing = true,
) {
  let stored: Stored = { banned_words: ["cheap"], version: 3, ...first };
  return stubApi({
    workspaces: roleOf(role, writing),
    brandKit: (method, body) => {
      if (method === "PUT") {
        if (put) return put();
        const { banned_words } = body as { banned_words: string[] };
        stored = { ...stored, banned_words, version: stored.version + 1 };
      }
      return json({ data: stored });
    },
  });
}

const section = (host: ParentNode) => host.querySelector<HTMLElement>('[data-testid="ai-words"]');
const listed = (host: ParentNode) =>
  [...host.querySelectorAll('[data-testid="ai-words-item"] bdi')].map((item) => item.textContent);
const press = async (host: ParentNode, text: string) => {
  click(byText<HTMLButtonElement>(host, "button", text));
  await settle();
};
const add = async (host: ParentNode, word: string) => {
  typeInto(field("ai-word"), word);
  await press(host, "Add");
};

describe("the words to avoid on the agent settings", () => {
  it("adds and removes words and saves the list with the version it read", async () => {
    const stub = stubKit("owner");
    const { host } = await openApp(PATH);
    await add(host, "  free ");
    await press(host, "Remove ⁨cheap⁩");
    expect(listed(host)).toEqual(["free"]);
    await press(host, "Save the list");
    const [call] = callsTo(stub, "PUT", KIT);
    expect(new Headers(call?.[1]?.headers).get("if-match")).toBe('"3"');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ banned_words: ["free"] });
    expect(host.textContent).toContain("List saved");
  });

  it.each([
    ["a repeat in other case", "CHEAP", "This is already in the list."],
    ["a word of 61 characters", "a".repeat(61), "Use at most 60 characters."],
  ])("refuses %s before it is added", async (_what, word, message) => {
    stubKit("owner");
    const { host } = await openApp(PATH);
    await add(host, word);
    expect(host.textContent).toContain(message);
    expect(listed(host)).toEqual(["cheap"]);
  });
});

describe("a word typed and not yet added when the list is saved", () => {
  it("saves a word typed and not yet added with the list", async () => {
    const stub = stubKit("owner");
    const { host } = await openApp(PATH);
    typeInto(field("ai-word"), "free");
    await press(host, "Save the list");
    const [call] = callsTo(stub, "PUT", KIT);
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ banned_words: ["cheap", "free"] });
    expect(listed(host)).toEqual(["cheap", "free"]);
    expect(field("ai-word").value).toBe("");
  });

  it("sends nothing while the typed word may not join the list", async () => {
    const stub = stubKit("owner");
    const { host } = await openApp(PATH);
    typeInto(field("ai-word"), "CHEAP");
    await press(host, "Save the list");
    expect(callsTo(stub, "PUT", KIT)).toHaveLength(0);
    expect(host.textContent).toContain("This is already in the list.");
    expect(document.activeElement).toBe(field("ai-word"));
  });
});

describe("what the list of words to avoid refuses and keeps", () => {
  it("says a full list is full", async () => {
    stubKit("owner", { banned_words: Array.from({ length: 200 }, (_, at) => `word ${at}`) });
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain("The list is full. Remove one to add another.");
  });

  it("keeps the typed list when someone else saved first, and offers the latest", async () => {
    stubKit("owner", {}, () => refusal("conflict", 409, { reason: "version_changed" }));
    const { host } = await openApp(PATH);
    await add(host, "free");
    await press(host, "Save the list");
    expect(host.textContent).toContain("The list was changed by someone else");
    expect(listed(host)).toEqual(["cheap", "free"]);
    await press(host, "Load the latest");
    await press(host, "Replace my list");
    expect(listed(host)).toEqual(["cheap"]);
  });

  it.each(["Replace my list", "Keep mine"])("gives the word field the focus after %s", async (answer) => {
    stubKit("owner", {}, () => refusal("conflict", 409, { reason: "version_changed" }));
    const { host } = await openApp(PATH);
    await add(host, "free");
    await press(host, "Save the list");
    await press(host, "Load the latest");
    byText<HTMLButtonElement>(host, "button", answer).focus();
    await press(host, answer);
    expect(document.activeElement).toBe(field("ai-word"));
  });

  it("gives the word field the focus after Cancel", async () => {
    stubKit("owner");
    const { host } = await openApp(PATH);
    await add(host, "free");
    byText<HTMLButtonElement>(host, "button", "Cancel").focus();
    await press(host, "Cancel");
    expect(document.activeElement).toBe(field("ai-word"));
  });

  it("keeps a word added while the save is on its way", async () => {
    let answer: (response: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    stubKit("owner", {}, () => held);
    const { host } = await openApp(PATH);
    await add(host, "free");
    await press(host, "Save the list");
    await add(host, "late");
    answer(json({ data: { banned_words: ["cheap", "free"], version: 4 } }));
    await settle();
    expect(listed(host)).toEqual(["cheap", "free", "late"]);
    expect(host.textContent).not.toContain("List saved");
  });
});

describe("who sees the words to avoid, and when there is nothing to show", () => {
  it.each(["editor", "viewer"])("lets a %s read the list with nothing to change", async (role) => {
    stubKit(role);
    const { host } = await openApp(PATH);
    expect(listed(host)).toEqual(["cheap"]);
    expect(section(host)?.querySelectorAll("button, input")).toHaveLength(0);
    expect(host.textContent).toContain("Only people who manage settings can change this list.");
    expect(host.textContent).not.toContain("You need the permission");
  });

  it("is not shown, and not read, while the writing features are off", async () => {
    const stub = stubKit("editor", {}, undefined, false);
    const { host } = await openApp(PATH);
    expect(section(host)).toBeNull();
    expect(host.textContent).toContain("You need the permission");
    expect(callsTo(stub, "GET", KIT)).toHaveLength(0);
  });

  it.each([
    ["an editor", "editor", true, true],
    ["an editor", "editor", false, false],
    ["an owner", "owner", false, true],
  ])("links the page for %s as %s with writing %s", async (_who, role, writing, linked) => {
    stubKit(role, {}, undefined, writing);
    const { host } = await openApp("/w/w1/settings/general");
    expect(host.querySelector(`a[href="${PATH}"]`) !== null).toBe(linked);
  });

  it("says it is empty", async () => {
    stubKit("owner", { banned_words: [] });
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain("No words yet.");
  });

  it("offers a retry when the list cannot be read", async () => {
    stubApi({ workspaces: roleOf("owner", true), brandKit: () => refusal("internal", 500) });
    const { host } = await openApp(PATH);
    expect(section(host)?.querySelector("button")).not.toBeNull();
  });
});
