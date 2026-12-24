import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { channelPage, click, closeApp, json, openApp, settle } from "../../../test/support/app";
import {
  allById,
  byId,
  CH,
  CHANNELS,
  callsOf,
  detailOf,
  field,
  POST,
  stubComposerApi,
  typeInto,
  VERSION_2,
  variantRow,
} from "../../../test/support/composer-api";

afterEach(closeApp);

const signedWith = (signature: string) =>
  CHANNELS.map((channel) =>
    channel.id === CH.thread ? { ...channel, default_signature: signature } : channel,
  );
const snippets = (...rows: unknown[]) => json({ data: rows, meta: { next_cursor: null } });
const brand = { id: "s1", kind: "variable", name: "brand", body_preview: "Acme", version: 1 };

function stub(signature: string, saved?: ReturnType<typeof variantRow>[]) {
  return stubComposerApi({
    channelList: () => channelPage(signedWith(signature), null, []),
    answer: (call) => {
      if (call.path === "snippets") return snippets(brand);
      if (call.method === "PATCH") return json({ data: { id: POST, version_id: VERSION_2 } });
      return saved && call.path === `posts/${POST}` ? detailOf(saved) : undefined;
    },
  });
}

async function open(path: string) {
  await openApp(path);
  await settle();
}
const openNew = () => open("/w/w1/posts/new");
const openSaved = () => open(`/w/w1/posts/${POST}/edit`);

const pick = async (id: string) => {
  const row = allById("picker-channel").find((label) => label.querySelector("input")?.value === id);
  await click(row as HTMLElement);
  await settle();
};
const write = async (testId: string, text: string) => {
  typeInto(field(testId), text);
  await settle();
};
const onTab = async (id: string) => {
  await click(document.querySelector<HTMLElement>(`[role="tab"][id$="${id}"]`) as HTMLElement);
  await settle();
};
const layerSwitch = () => byId("variant-layer")?.querySelector<HTMLInputElement>("input");
// Leaving a field saves at once.
const leave = async (testId: string) => {
  await act(() => {
    field(testId).focus();
    field(testId).blur();
  });
  await settle();
};
const savedText = (api: ReturnType<typeof stubComposerApi>) => {
  const body = callsOf(api, "PATCH", `/posts/${POST}`).at(-1)?.body as
    | { draft: { variants: { channel_id: string; text: string }[] } }
    | undefined;
  return body?.draft.variants.find((one) => one.channel_id === CH.thread)?.text;
};

describe("a signed channel in the composer", () => {
  it("gets what is typed in the shared text, with its signature, and counts both", async () => {
    stub("- Acme");
    await openNew();
    await pick(CH.thread);
    await write("composer-base", "Hello");
    expect(byId(`counter-${CH.thread}`)?.textContent).toContain("13 of 280");
    await onTab(CH.thread);
    expect(field("composer-variant-text").value).toBe("Hello\n\n- Acme");
    expect(layerSwitch()?.checked).toBe(true);
  });

  it("keeps the signature attached after a reload, and sends it with the new text", async () => {
    const api = stub("- Acme", [variantRow(CH.thread, "Hello\n\n- Acme")]);
    await openSaved();
    expect(field("composer-base").value).toBe("Hello");
    await write("composer-base", "Hello again");
    await leave("composer-base");
    expect(savedText(api)).toBe("Hello again\n\n- Acme");
  });

  it("sends the plain text once the switch is off", async () => {
    const api = stub("- Acme", [variantRow(CH.thread, "Hello\n\n- Acme")]);
    await openSaved();
    await onTab(CH.thread);
    await click(layerSwitch() as HTMLElement);
    await settle();
    expect(field("composer-variant-text").value).toBe("Hello");
    await leave("composer-variant-text");
    expect(savedText(api)).toBe("Hello");
  });

  it("loses the switch once its text is its own, which then goes as it stands", async () => {
    const api = stub("- Acme", [variantRow(CH.thread, "Hello\n\n- Acme")]);
    await openSaved();
    await onTab(CH.thread);
    await write("composer-variant-text", "Hello\n\n- Acme!");
    expect(layerSwitch() ?? null).toBeNull();
    await leave("composer-variant-text");
    expect(savedText(api)).toBe("Hello\n\n- Acme!");
  });

  it("lays a signature with a variable with the value written in, and finds it attached again", async () => {
    stub("- {{brand}}", [variantRow(CH.thread, "Hello\n\n- Acme")]);
    await openSaved();
    expect(field("composer-base").value).toBe("Hello");
  });
});

const UTM = { source: "x", medium: "social", campaign: "acme", content: null, term: null };

describe("the switch for a channel's defaults", () => {
  it.each([
    ["a signature", { default_signature: "- Acme" }, "Add this channel's signature"],
    ["UTM values", { default_utm: UTM }, "Add this channel's UTM"],
    ["both", { default_signature: "- Acme", default_utm: UTM }, "Add this channel's signature and UTM"],
  ])("names what a channel with %s adds", async (_what, defaults, label) => {
    const channels = CHANNELS.map((one) => (one.id === CH.thread ? { ...one, ...defaults } : one));
    stubComposerApi({
      channelList: () => channelPage(channels, null, []),
      answer: (call) => (call.path === "snippets" ? snippets() : undefined),
    });
    await openNew();
    await pick(CH.thread);
    await onTab(CH.thread);
    expect(byId("variant-layer")?.textContent).toBe(label);
  });
});
