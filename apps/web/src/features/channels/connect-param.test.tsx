import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECT_WS,
  channelPage,
  channelRow,
  closeApp,
  json,
  openApp,
  PROVIDERS,
  settle,
  stubApi,
  uuidWorkspaces,
} from "../../../test/support/app";

afterEach(closeApp);

const PATH = `/w/${CONNECT_WS}/channels`;
const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
const byId = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function visit(query: string, providers: readonly object[] = PROVIDERS) {
  stubApi({
    workspaces: uuidWorkspaces(),
    providers: () => json({ data: providers }),
    channelList: () =>
      channelPage([channelRow({ id: "0190a000-0000-7000-8000-00000000e001" })], null, ["connect"]),
  });
  const opened = await openApp(`${PATH}${query}`);
  await settle();
  return opened;
}

describe("the channels page with ?connect=", () => {
  it("opens the dialog of the network named by a known key, ready to start that network", async () => {
    const known = String(PROVIDERS[0]?.id);
    await visit(`?connect=${known}`);
    expect(dialog()).not.toBeNull();
    expect(byId(document.body, "tile-start")?.dataset.providerId).toBe(known);
  });

  it("applies to the first open only: the parameter goes, and the next open shows every network", async () => {
    const first = PROVIDERS[0] as (typeof PROVIDERS)[number];
    const second = { ...first, id: "fixture_other", display_name: "Other Network" };
    const { router } = await visit(`?connect=${first.id}`, [first, second]);
    const named = document.body.querySelectorAll('[data-testid="tile-start"]').length;
    await act(async () => (byId(document.body, "wizard-cancel") as HTMLElement).click());
    await settle();
    const search = router.state.location.search;
    await act(async () => (byId(document.body, "hub-add") as HTMLElement).click());
    await settle();
    expect([named, search, document.body.querySelectorAll('[data-testid="tile-start"]').length]).toEqual([
      1,
      "",
      2,
    ]);
  });

  it.each([
    ["an unknown key", "?connect=no_such_network"],
    ["an empty key", "?connect="],
  ])("opens the hub plainly for %s, with no dialog", async (_name, query) => {
    const { host } = await visit(query);
    expect(dialog()).toBeNull();
    expect(byId(host, "hub-state")).not.toBeNull();
  });
});
