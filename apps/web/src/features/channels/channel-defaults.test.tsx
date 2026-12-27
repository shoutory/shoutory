import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECT_CHANNEL,
  CONNECT_WS,
  callsTo,
  channelRow,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  settle,
  uuidWorkspaces,
} from "../../../test/support/app";
import { type ChannelApi, providersWith, stubChannelApi } from "../../../test/support/channel-api";

afterEach(closeApp);

const SIGNATURE = "0190a000-0000-7000-8000-00000000d001";
const PRESET = "0190a000-0000-7000-8000-00000000d002";
const signature = {
  id: SIGNATURE,
  kind: "signature",
  name: "Team sign-off",
  body_preview: "Acme",
  version: 1,
};
const snippet = { ...signature, id: "0190a000-0000-7000-8000-00000000d003", kind: "snippet", name: "Intro" };
const preset = {
  id: PRESET,
  name: "Spring",
  source: "social",
  medium: "post",
  campaign: "spring",
  content: null,
  term: null,
};
const rows =
  (...items: unknown[]) =>
  () =>
    json({ data: items, meta: { next_cursor: null } });
const presets =
  (...items: unknown[]) =>
  () =>
    json({ data: { items } });
const answer = (change: Record<string, unknown> = {}) =>
  json({ data: channelRow({ actions: ["rename"], ...change }) });

async function visit(api: ChannelApi = {}) {
  const stub = stubChannelApi({
    workspaces: uuidWorkspaces(),
    providers: providersWith({ id: "fixture_oauth", display_name: "Fixture Network" }),
    channel: () => answer(),
    snippets: rows(signature, snippet),
    presets: presets(preset),
    ...api,
  });
  const opened = await openApp(`/w/${CONNECT_WS}/channels/${CONNECT_CHANNEL}`);
  await settle();
  return { stub, ...opened };
}
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const choose = async (list: string, option: string) => {
  await click(byId(list) as HTMLElement);
  await click(byId(`${list}-${option}`) as HTMLElement);
  await settle();
};
const offered = async (list: string) => {
  await click(byId(list) as HTMLElement);
  return [...document.querySelectorAll('[role="option"]')].map((one) => one.textContent);
};

describe("a channel's signature and UTM preset", () => {
  it("offers the workspace's signatures and UTM presets, None first, and shows what is set", async () => {
    await visit({ channel: () => answer({ default_signature_id: SIGNATURE }) });
    expect(byId("channel-signature")?.textContent).toContain("Team sign-off");
    expect(byId("channel-utm")?.textContent).toContain("None");
    expect(await offered("channel-signature")).toEqual(["None", "Team sign-off"]);
  });

  it("saves a choice at once, both ids in one request", async () => {
    let sent: unknown[] = [];
    await visit({
      channel: () => answer({ default_utm_preset_id: PRESET }),
      defaults: (body) => {
        sent = [...sent, body];
        return answer({ default_signature_id: SIGNATURE, default_utm_preset_id: PRESET });
      },
    });
    await choose("channel-signature", SIGNATURE);
    expect(sent).toEqual([{ signature_id: SIGNATURE, utm_preset_id: PRESET }]);
    expect(byId("channel-signature")?.textContent).toContain("Team sign-off");
  });

  it("takes a default off with None", async () => {
    let sent: unknown;
    await visit({
      channel: () => answer({ default_signature_id: SIGNATURE }),
      defaults: (body) => {
        sent = body;
        return answer();
      },
    });
    await choose("channel-signature", "none");
    expect(sent).toEqual({ signature_id: null, utm_preset_id: null });
  });
});

describe("a choice whose answer is lost", () => {
  it("is not said to be unsaved", async () => {
    await visit({ defaults: () => Promise.reject(new TypeError("Failed to fetch")) });
    await choose("channel-signature", SIGNATURE);
    expect(byId("channel-defaults-error")?.textContent).toContain("We could not tell what happened");
    expect(byId("channel-defaults-error")?.textContent).not.toContain("not saved");
  });
});

describe("the two choices' states", () => {
  it("says where to make one when the workspace has none", async () => {
    await visit({ snippets: rows(snippet), presets: presets() });
    expect(byId("channel-signature")).toBeNull();
    expect(byId("channel-signature-none-yet")?.querySelector("a")?.getAttribute("href")).toBe(
      `/w/${CONNECT_WS}/posts/new`,
    );
    expect(byId("channel-utm-none-yet")?.querySelector("a")?.getAttribute("href")).toBe(
      `/w/${CONNECT_WS}/utm-presets`,
    );
  });

  it("shows a placeholder while the lists are read", async () => {
    await visit({ snippets: () => new Promise<Response>(() => undefined) });
    expect(byId("channel-defaults")?.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(byId("channel-signature")).toBeNull();
  });

  it("says a list could not be read, and reads again on Retry", async () => {
    let failing = true;
    await visit({
      presets: () => (failing ? refusal("internal_error", 500) : json({ data: { items: [preset] } })),
    });
    const panel = () => byId("channel-defaults")?.querySelector('[role="alert"]');
    expect(panel()).not.toBeNull();
    failing = false;
    const again = [...(byId("channel-defaults")?.querySelectorAll("button") ?? [])].find(
      (one) => one.textContent === "Retry",
    );
    await click(again as HTMLElement);
    await settle();
    expect(byId("channel-utm")).not.toBeNull();
  });

  it("keeps the choice and says why when the person may not change it", async () => {
    await visit({ defaults: () => refusal("forbidden", 403) });
    await choose("channel-signature", SIGNATURE);
    expect(byId("channel-defaults-error")?.textContent).toContain("Your choice was not saved");
    expect(byId("channel-defaults-error")?.textContent).toContain("Ask a workspace Owner or Admin");
    expect(byId("channel-signature")?.textContent).toContain("None");
  });

  it("offline, a choice cannot be made and says why", async () => {
    const { stub } = await visit();
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(byId("channel-signature")?.getAttribute("aria-disabled")).toBe("true");
    expect(byId("channel-defaults")?.textContent).toMatch(/offline/i);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(callsTo(stub, "PUT", "/defaults")).toHaveLength(0);
  });

  it("reads and shows nothing for a person who may not manage the channel", async () => {
    const { stub } = await visit({ channel: () => answer({ actions: [] }) });
    expect(byId("channel-defaults")).toBeNull();
    expect(callsTo(stub, "GET", "/snippets")).toHaveLength(0);
  });
});
