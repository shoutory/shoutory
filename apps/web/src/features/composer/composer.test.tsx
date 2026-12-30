import { validatePostRequest } from "@shoutory/core/posts/validate";
import { afterEach, describe, expect, it } from "vitest";
import {
  channelPage,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  roleOf,
  settle,
} from "../../../test/support/app";
import {
  allById,
  BROKEN,
  byId,
  CH,
  CHANNELS,
  detailOf,
  field,
  POST,
  PROVIDER_LIST,
  stubComposerApi,
  typeInto,
  variantRow,
} from "../../../test/support/composer-api";

afterEach(closeApp);

async function open(api: Parameters<typeof stubComposerApi>[0] = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi(api);
  const opened = await openApp("/w/w1/posts/new", locale);
  await settle();
  return { stub, ...opened };
}

const pick = async (...ids: string[]) => {
  for (const id of ids) {
    const row = allById("picker-channel").find((label) => label.querySelector(`input`)?.value === id);
    await click(row as HTMLElement);
  }
  await settle();
};

const write = async (text: string) => {
  typeInto(field("composer-base"), text);
  await settle();
};

describe("a channel named in the address of a new post", () => {
  const counters = () => [CH.short, CH.bytes, CH.broken].flatMap((id) => allById(`counter-${id}`)).length;

  it.each([
    ["a connected channel of the workspace", CH.short, 1],
    ["a channel that needs reconnecting", CH.broken, 0],
    ["a channel the workspace does not have", "0190a000-0000-7000-8000-0000000000ff", 0],
    ["something that is not a channel id", "../../x", 0],
  ])("starts with %s", async (_name, channel, selected) => {
    stubComposerApi();
    await openApp(`/w/w1/posts/new?channel=${encodeURIComponent(channel)}`);
    await settle();
    expect(allById("picker-channel")).not.toHaveLength(0);
    expect(counters()).toBe(selected);
  });
});

describe("the composer without the permission to write", () => {
  it("reads as a refusal, not as a load that failed", async () => {
    const refused = () => refusal("forbidden", 403);
    await open({ channelList: refused, answer: refused });
    expect(document.body.textContent).toContain("You do not have access to this page");
    expect(document.body.textContent).not.toMatch(/could not|try again/i);
  });
});

describe("a stored draft the composer cannot read", () => {
  it("ends in an error and not in a wait", async () => {
    const id = "0190a000-0000-7000-8000-0000000001a1";
    const card = { uri: "https://example.com/a", title: "Page title", description: "" };
    const media = [{ position: 0, media_id: id, alt_text: null, crop: null }];
    const answer = () => detailOf([variantRow(CH.thread, "Words", { card, media })]);
    stubComposerApi({ answer: (call) => (call.path === `posts/${POST}` ? answer() : undefined) });
    await openApp(`/w/w1/posts/${POST}/edit`);
    await settle();
    expect(document.body.textContent).toContain("We could not open the composer");
    expect(document.body.textContent).not.toContain("Loading");
  });
});

describe("channels and counters", () => {
  it("four channels each show their own counter for the same text", async () => {
    await open();
    await pick(CH.short, CH.bytes, CH.weighted, CH.thread);
    await write("Hello there");
    const counters = [CH.short, CH.bytes, CH.weighted, CH.thread].map(
      (id) => byId(`counter-${id}`)?.textContent,
    );
    expect(counters[0]).toContain("11 of 20");
    expect(counters[1]).toContain("11 of 30 bytes");
    expect(counters[2]).toContain("11 of 10");
    expect(counters[2]).toContain("1 over");
    expect(counters[3]).toContain("11 of 280");
  });

  it.each([
    ["graphemes", CH.short, "áb́", "2 of 20"],
    ["utf-8 bytes", CH.bytes, "مرحبا", "10 of 30 bytes"],
    ["weighted Arabic", CH.weighted, "مرحبا", "10 of 10"],
    ["a link at its fixed weight", CH.weighted, "https://example.test/a-long-address", "23 of 10"],
  ])("counts %s as the shared rule does", async (_name, channel, text, words) => {
    await open();
    await pick(channel);
    await write(text);
    expect(byId(`counter-${channel}`)?.textContent).toContain(words);
  });

  it("text over a limit says by how much and blocks with a link to the field", async () => {
    await open();
    await pick(CH.short);
    await write("x".repeat(32));
    expect(byId(`counter-${CH.short}-over`)?.textContent).toBe("12 over");
    const issue = byId("check-issue");
    expect(issue?.textContent).toContain("12 over");
    await click(byId("check-go") as HTMLElement);
    await settle();
    expect(document.activeElement).toBe(field("composer-base"));
  });
});

describe("a network that counts code points", () => {
  it("shows the count of a text with emoji that the server's validation answers", async () => {
    const counting = { unit: "codepoints" } as const;
    const listed = PROVIDER_LIST.map((one) => (one.id === "short_net" ? { ...one, counting } : one));
    await open({ providers: () => json({ data: listed }) });
    await pick(CH.short);
    const text = "Hi \u{1F600}\u{1F468}\u{200D}\u{1F469}";
    await write(text);
    const rules = {
      counting,
      limits: { textLength: { value: 20 } },
      capabilities: ["text" as const],
      followUpRoles: [],
    };
    const [verdict] = validatePostRequest(
      [{ channel_id: CH.short, locale: null, post_type: "text", text, parts: [], settings: {}, media: [] }],
      new Map([[CH.short, rules]]),
      new Map(),
    ).channels;
    expect(verdict?.counts[0]?.counted_length).toBe(7);
    expect(byId(`counter-${CH.short}`)?.textContent).toContain("7 of 20");
  });
});

describe("variants", () => {
  it("a channel tab follows the base until it is typed in, and reset returns to the base", async () => {
    await open();
    await pick(CH.short);
    await write("Base words");
    await click(byId("tab-channel") as HTMLElement);
    await settle();
    expect(byId("variant-badge")?.dataset.overridden).toBe("false");
    expect(field("composer-variant-text").value).toBe("Base words");
    typeInto(field("composer-variant-text"), "Own words");
    await settle();
    expect(byId("variant-badge")?.dataset.overridden).toBe("true");
    await click(byId("variant-reset") as HTMLElement);
    await settle();
    expect(field("composer-variant-text").value).toBe("Base words");
  });

  it("the post type list holds only what the channel's provider takes", async () => {
    await open();
    await pick(CH.short);
    await click(byId("tab-channel") as HTMLElement);
    await settle();
    await click(byId("variant-post-type") as HTMLElement);
    const options = [...document.body.querySelectorAll('[role="option"]')].map((one) => one.textContent);
    expect(options).toEqual(["Text", "One image", "Several images"]);
  });
});

describe("a counter and the text it counts", () => {
  const describedBy = (element: Element | null) =>
    (element?.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.getAttribute("data-testid"));

  it("the shared text is described by the counter of each channel that uses it", async () => {
    await open();
    await pick(CH.short, CH.bytes);
    expect(describedBy(field("composer-base"))).toEqual([`counter-${CH.short}`, `counter-${CH.bytes}`]);
  });

  it("the text of one channel is described by its own counter", async () => {
    await open();
    await pick(CH.short);
    await click(byId("tab-channel") as HTMLElement);
    await settle();
    expect(describedBy(field("composer-variant-text"))).toContain("variant-counter");
  });
});

describe("the picker", () => {
  it("a channel that needs reconnecting says so and can still be picked for a draft", async () => {
    await open({ channelList: () => channelPage([...CHANNELS, BROKEN], null, []) });
    expect(byId("picker-reconnect")?.textContent).toContain("Reconnect needed");
    await pick(CH.broken);
    expect(allById("tab-channel")).toHaveLength(1);
  });

  it("the state of a channel is part of the name of its checkbox", async () => {
    await open({ channelList: () => channelPage([...CHANNELS, BROKEN], null, []) });
    const nameOf = (id: string) => {
      const box = allById("picker-channel").find((label) => label.querySelector("input")?.value === id);
      return (box?.querySelector("input")?.getAttribute("aria-labelledby") ?? "")
        .split(" ")
        .map((part) => document.getElementById(part)?.textContent ?? "")
        .join(" ");
    };
    expect(nameOf(CH.broken)).toContain("Reconnect needed");
    const connected = byId("picker-state")?.textContent ?? "";
    expect(connected).not.toBe("");
    expect(nameOf(CH.short)).toContain(connected);
  });

  it("select all picks every channel and a second press clears them", async () => {
    await open();
    await click(byId("picker-all") as HTMLElement);
    await settle();
    expect(allById("tab-channel")).toHaveLength(4);
    await click(byId("picker-all") as HTMLElement);
    await settle();
    expect(allById("tab-channel")).toHaveLength(0);
  });

  it.each([
    ["en", "Beta"],
    ["ar", "تجريبي"],
  ] as const)(
    "a beta provider's group says %s Beta and a general-availability one says nothing",
    async (locale, word) => {
      await open({}, locale);
      const labels = allById("picker-beta");
      expect(labels.map((label) => label.closest("[aria-label]")?.getAttribute("aria-label"))).toEqual([
        "Bytes Net",
      ]);
      expect(labels[0]?.textContent).toBe(word);
    },
  );

  it("a workspace with no channel offers to connect one", async () => {
    await open({ channelList: () => channelPage([], null, []) });
    expect(byId("picker-connect")).not.toBeNull();
  });
});

describe("who may edit", () => {
  it.each(["viewer", "approver"])("%s sees the composer read-only with the reason", async (role) => {
    await open({ workspaces: roleOf(role) });
    expect(byId("composer-readonly")?.textContent).toContain("View only");
    expect(field("composer-base").readOnly).toBe(true);
  });
});

describe("Arabic", () => {
  it("keeps the counter right and lets the text decide its own direction", async () => {
    await open({}, "ar");
    await pick(CH.weighted);
    await write("مرحبا");
    expect(field("composer-base").getAttribute("dir")).toBe("auto");
    expect(byId(`counter-${CH.weighted}`)?.textContent).toContain("10");
    expect(document.body.textContent).toContain("نص المنشور");
    expect(document.body.textContent).not.toContain("Post text");
    expect(byId(`counter-${CH.weighted}-over`)).toBeNull();
  });
});
