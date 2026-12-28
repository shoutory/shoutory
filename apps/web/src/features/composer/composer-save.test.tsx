import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  click,
  closeApp,
  json,
  mediaRow,
  openApp,
  refusal,
  SESSION,
  settle,
} from "../../../test/support/app";
import {
  allById,
  byId,
  type Call,
  CH,
  callsOf,
  detailOf,
  field,
  POST,
  stubComposerApi,
  typeInto,
  VERSION_1,
  VERSION_2,
  VERSION_3,
  variantRow,
} from "../../../test/support/composer-api";
import type { Doc } from "./composer-data";
import { useSaver } from "./composer-save";

afterEach(() => {
  vi.restoreAllMocks();
  closeApp();
});

const created = () => json({ data: { id: POST, version_id: VERSION_1 } }, 201);
const patched = (version = VERSION_2) =>
  json({ data: { id: POST, version_id: version, pending_changes: [] } });

async function open(answer: (call: Call) => Response | undefined, path = "/w/w1/posts/new") {
  const stub = stubComposerApi({ answer });
  const opened = await openApp(path);
  await settle();
  return { stub, ...opened };
}

const pickShort = async () => {
  const label = allById("picker-channel").find((one) => one.querySelector("input")?.value === CH.short);
  await click(label as HTMLElement);
  await settle();
};

const after = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

const write = async (text: string) => {
  typeInto(field("composer-base"), text);
  await settle();
};

const SAVED = [variantRow(CH.short, "Draft one")];

describe("saving as the person writes", () => {
  it("the first change creates the post after two quiet seconds, then each change is saved against the version it saw", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stub, router } = await open((call) => {
      if (call.method === "POST" && call.path === "posts") return created();
      if (call.method === "PATCH") return patched();
      if (call.method === "GET" && call.path === `posts/${POST}`) return detailOf(SAVED);
      return undefined;
    });
    await pickShort();
    await write("Draft one");
    await after(1999);
    expect(callsOf(stub, "POST", "/posts")).toHaveLength(0);
    await after(1);
    const [made] = callsOf(stub, "POST", "/posts");
    expect(made?.body).toEqual({ draft: { variants: [variantRow(CH.short, "Draft one")] } });
    expect(made?.headers["Idempotency-Key"]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}/edit`);
    await write("Draft two");
    await after(2000);
    const [changed] = callsOf(stub, "PATCH", `/posts/${POST}`);
    expect(changed?.headers["If-Match"]).toBe(`"${VERSION_1}"`);
    expect(byId("save-indicator")?.textContent).toContain("Saved");
    expect(byId("save-announce")?.textContent).toBe("");
  });

  it("nothing is sent for a post with no channel, and the indicator says so", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stub } = await open(() => undefined);
    await write("Words but nowhere to send them");
    await after(5000);
    expect(callsOf(stub, "POST", "/posts")).toHaveLength(0);
    expect(byId("save-indicator")?.textContent).toContain("Unsaved");
  });
});

describe("a save that has to wait", () => {
  it("is tried again after the pause, and not at all once the composer is gone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stub, router } = await open((call) => {
      if (call.method === "PATCH") return refusal("too_many_requests", 429);
      if (call.method === "GET" && call.path === `posts/${POST}`) return detailOf(SAVED);
      return undefined;
    }, `/w/w1/posts/${POST}/edit`);
    await write("Changed words");
    await after(2000);
    await settle();
    expect(byId("save-indicator")?.getAttribute("data-state")).toBe("paused");
    expect(callsOf(stub, "PATCH", `/posts/${POST}`)).toHaveLength(1);
    await act(async () => {
      await router.navigate("/w/w1/posts");
    });
    expect(byId("save-indicator")).toBeNull();
    await after(10_000);
    expect(callsOf(stub, "PATCH", `/posts/${POST}`)).toHaveLength(1);
  });
});

describe("the key of the create", () => {
  // The first create is lost on the network; what the second one carries tells a retry from a new document.
  async function afterLostCreate(next: string[]) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stub } = await open((call) => {
      if (call.method === "POST" && call.path === "posts") return created();
      if (call.method === "PATCH") return patched();
      if (call.method === "GET" && call.path === `posts/${POST}`) return detailOf(SAVED);
      return undefined;
    });
    const inner = globalThis.fetch;
    let lost = true;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (lost && init?.method === "POST" && path.endsWith("/posts")) {
        lost = false;
        stub(path, init);
        return Promise.reject(new TypeError("network"));
      }
      return inner(path, init);
    });
    await pickShort();
    await write("Draft one");
    await after(2000);
    for (const text of next) await write(text);
    await after(2000);
    await settle();
    return callsOf(stub, "POST", "/posts").map((call) => call.headers["Idempotency-Key"]);
  }

  it("is the same on a retry after a network failure", async () => {
    const keys = await afterLostCreate(["Draft one, edited", "Draft one"]);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it("is new once the document has changed", async () => {
    const keys = await afterLostCreate(["Draft one, changed"]);
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("a save whose answer was lost", () => {
  it("is sent again as it was before the newer words, so the writer meets no conflict with themself", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stub } = await open((call) => {
      if (call.method === "PATCH") return patched();
      if (call.method === "GET" && call.path === `posts/${POST}`) return detailOf(SAVED);
      return undefined;
    }, `/w/w1/posts/${POST}/edit`);
    const inner = globalThis.fetch;
    let lost = true;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (!lost || init?.method !== "PATCH") return inner(path, init);
      lost = false;
      stub(path, init);
      return Promise.reject(new TypeError("network"));
    });
    await write("First words");
    await after(2000);
    await write("Newer words");
    await after(2000);
    await settle();
    const sent = callsOf(stub, "PATCH", `/posts/${POST}`);
    expect(sent.map((call) => [call.body, call.headers["If-Match"]]).slice(0, 2)).toEqual([
      [sent[0]?.body, `"${VERSION_1}"`],
      [sent[0]?.body, `"${VERSION_1}"`],
    ]);
    expect(sent.at(-1)?.headers["If-Match"]).toBe(`"${VERSION_2}"`);
    expect(JSON.stringify(sent.at(-1)?.body)).toContain("Newer words");
  });
});

const SHOP_VARIANT = {
  channelId: CH.short,
  locale: null,
  postType: "text" as const,
  override: null,
  threadParts: [],
  firstComment: "",
  mediaOverride: null,
  settings: {},
};
const SHOP_DOC: Doc = { base: "Hi {{shop}}", baseMedia: [], variants: [SHOP_VARIANT] };
const noop = () => undefined;
let send: (resolve?: boolean) => Promise<boolean> = () => Promise.resolve(false);

function Saver({ shop }: { shop: string }) {
  const args = { userId: "u1", workspace: "w1", postId: POST, version: VERSION_1, doc: SHOP_DOC };
  send = useSaver({
    ...args,
    canSave: true,
    values: { shop },
    onCreated: () => noop,
    onReplace: noop,
  }).saveNow;
  return null;
}

// The saver alone: a publish button stays off while a change is unsaved, so the page cannot be driven to this.
describe("a send with the variables written in, after one whose answer was lost", () => {
  it("sends the lost one again first, although the words on the screen are the same", async () => {
    const stub = stubComposerApi({ answer: (call) => (call.method === "PATCH" ? patched() : undefined) });
    const inner = globalThis.fetch;
    let down = true;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (!down) return inner(path, init);
      stub(path, init);
      return Promise.reject(new TypeError("network"));
    });
    const root = createRoot(document.createElement("div"));
    const draw = (shop: string) =>
      act(() => {
        root.render(
          <MemoryRouter>
            <Saver shop={shop} />
          </MemoryRouter>,
        );
      });
    draw("Joe");
    await act(async () => void (await send(true)));
    down = false;
    draw("Ann");
    await act(async () => void (await send(true)));
    act(() => root.unmount());
    const sent = callsOf(stub, "PATCH", `/posts/${POST}`).map((call) => [
      /Hi (\w+)/.exec(JSON.stringify(call.body))?.[1],
      call.headers["If-Match"],
    ]);
    expect(sent).toEqual([
      ["Joe", `"${VERSION_1}"`],
      ["Joe", `"${VERSION_1}"`],
      ["Ann", `"${VERSION_2}"`],
    ]);
  });
});

describe("a save refused because the post is already going out", () => {
  it("says the post is on its way, and offers no save of the same again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await open((call) => {
      if (call.method === "PATCH") return refusal("conflict", 409, { reason: "post_in_flight" });
      if (call.method === "GET" && call.path === `posts/${POST}`) return detailOf(SAVED);
      return undefined;
    }, `/w/w1/posts/${POST}/edit`);
    await write("Changed words");
    await after(2000);
    await settle();
    expect(byId("save-failure")?.textContent).toContain("is being sent right now");
    expect(byId("save-retry")).toBeNull();
  });
});

describe("offline", () => {
  const BUFFER = `shoutory.draft.${SESSION.data.user.id}.w1.new`;

  it("keeps the words on this device and says they are not on the server", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { stub } = await open(() => undefined);
    await pickShort();
    await write("Written offline");
    await after(3000);
    expect(callsOf(stub, "POST", "/posts")).toHaveLength(0);
    expect(byId("save-indicator")?.textContent).toContain("Not saved to the server");
    expect(byId("save-announce")?.textContent).toContain("Not saved to the server");
    expect(JSON.parse(localStorage.getItem(BUFFER) ?? "{}").doc.base).toBe("Written offline");
  });

  it("offers the kept words on reopening and restores them on request", async () => {
    const doc = {
      base: "Buffered words",
      baseMedia: [],
      variants: [
        {
          channelId: CH.short,
          locale: null,
          postType: "text",
          override: null,
          threadParts: [],
          firstComment: "",
          mediaOverride: null,
          settings: {},
        },
      ],
    };
    localStorage.setItem(BUFFER, JSON.stringify({ at: "2026-11-28T10:00:00.000Z", doc }));
    await open(() => undefined);
    expect(byId("restore-offer")?.textContent).toContain("We found unsaved changes");
    byId("restore-yes")?.focus();
    await click(byId("restore-yes") as HTMLElement);
    await settle();
    expect(field("composer-base").value).toBe("Buffered words");
    expect(byId("restore-offer")).toBeNull();
    // The banner closed with the keyboard in it.
    expect(document.activeElement).not.toBe(document.body);
  });

  it("a storage that refuses is not a failure", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await open(() => undefined);
    await pickShort();
    await write("Still works");
    expect(field("composer-base").value).toBe("Still works");
  });
});

// Writes while offline, so the words are kept on the device, then closes the app and leaves the storage as it was.
async function keepWordsAndClose() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const offline = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await open(() => undefined);
  await pickShort();
  await write("Private words");
  await after(3000);
  const kept = Object.entries({ ...localStorage });
  offline.mockRestore();
  closeApp();
  for (const [key, value] of kept) localStorage.setItem(key, value);
}
const keptWords = () => Object.values({ ...localStorage }).filter((value) => value.includes("Private words"));

const INVITE = `/invite#invitetoken${"a".repeat(32)}`;
const another = () => refusal("forbidden", 403, { reason: "email_mismatch" });

describe("the words kept on the device belong to the person who wrote them", () => {
  it("are not offered to another member of the same browser", async () => {
    await keepWordsAndClose();
    stubComposerApi({
      session: () => json({ data: { ...SESSION.data, user: { ...SESSION.data.user, id: "u-other" } } }),
    });
    await openApp("/w/w1/posts/new");
    await settle();
    expect(field("composer-base").value).toBe("");
    expect(byId("restore-offer")).toBeNull();
  });

  it("are gone after a sign out from the account menu", async () => {
    await keepWordsAndClose();
    // One copy from before the keys named their writer, and one of another person.
    localStorage.setItem("shoutory.composer.w1.new", "Private words, unowned");
    localStorage.setItem("shoutory.draft.u-other.w1.new", "Their words");
    stubComposerApi();
    const { host } = await openApp("/w/w1");
    expect(keptWords()).toHaveLength(2);
    await click(byText(host, "button", "Account"));
    await click(byText(document.body, "button", "Sign out"));
    await settle();
    expect(keptWords()).toEqual([]);
    expect(localStorage.getItem("shoutory.draft.u-other.w1.new")).toBe("Their words");
  });

  it("are gone after the sign out an invitation for another address offers", async () => {
    await keepWordsAndClose();
    stubComposerApi({ acceptInvitation: another });
    const { host } = await openApp(INVITE);
    await click(byText(host, "button", "Accept invitation"));
    await settle();
    await click(byText(host, "button", "Sign out"));
    await settle();
    expect(keptWords()).toEqual([]);
  });
});

describe("what is announced about saving", () => {
  it("says so when saving works again after it did not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await open((call) => {
      if (call.method === "POST" && call.path === "posts") return created();
      if (call.method === "PATCH") return patched();
      if (call.method === "GET" && call.path === `posts/${POST}`) return detailOf(SAVED);
      return undefined;
    });
    await pickShort();
    await write("Written offline");
    await after(3000);
    const live = byId("save-announce");
    expect(live?.textContent).toContain("Not saved to the server");
    onLine.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await after(2000);
    await settle();
    expect(byId("save-indicator")?.textContent).toContain("Saved");
    expect(byId("save-announce")).toBe(live);
    expect(live?.textContent).toContain("Saved again");
  });
});

const theirs = () =>
  json({
    data: {
      id: VERSION_3,
      version_no: 3,
      kind: "save",
      created_by: "u2",
      created_at: "2026-11-28T10:00:00.000Z",
      draft: { variants: [variantRow(CH.short, "Their words")] },
    },
  });

async function stale(theirReads: (read: number) => Response = theirs) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let patches = 0;
  let reads = 0;
  const opened = await open((call) => {
    if (call.method === "PATCH") {
      patches += 1;
      return patches === 1
        ? refusal("precondition_failed", 412, { current_version_id: VERSION_3 })
        : patched();
    }
    if (call.method === "GET" && call.path.endsWith(`versions/${VERSION_3}`)) return theirReads(reads++);
    if (call.method === "GET" && call.path === `posts/${POST}`) return detailOf(SAVED);
    return undefined;
  }, `/w/w1/posts/${POST}/edit`);
  await write("Mine, a bit changed");
  await after(2000);
  await settle();
  return opened;
}

describe("a draft changed elsewhere", () => {
  it("shows both versions and keeping mine saves again against the newer version", async () => {
    const { stub } = await stale();
    const dialog = byId("conflict-dialog");
    expect(dialog?.textContent).toContain("Mine, a bit changed");
    expect(dialog?.textContent).toContain("Their words");
    await click(byId("conflict-mine") as HTMLElement);
    await settle();
    const patches = callsOf(stub, "PATCH", `/posts/${POST}`);
    expect(patches).toHaveLength(2);
    expect(patches[1]?.headers["If-Match"]).toBe(`"${VERSION_3}"`);
    expect(byId("conflict-dialog")).toBeNull();
  });

  it("using theirs replaces the text and sends nothing", async () => {
    const { stub } = await stale();
    await click(byId("conflict-theirs") as HTMLElement);
    await settle();
    expect(field("composer-base").value).toBe("Their words");
    expect(callsOf(stub, "PATCH", `/posts/${POST}`)).toHaveLength(1);
  });
});

describe("a conflicted draft whose other version cannot be read", () => {
  it("says so, offers Try again and keeps Keep mine off until it is read", async () => {
    const { stub } = await stale((read) => (read === 0 ? refusal("internal_error", 500) : theirs()));
    const dialog = byId("conflict-dialog");
    expect(dialog?.textContent).toContain("We could not load their version");
    expect(byId("conflict-mine")?.getAttribute("aria-disabled")).toBe("true");
    expect(byId("conflict-theirs")?.getAttribute("aria-disabled")).toBe("true");
    await click(byId("conflict-mine") as HTMLElement);
    await settle();
    expect(callsOf(stub, "PATCH", `/posts/${POST}`)).toHaveLength(1);
    await click(byId("conflict-retry") as HTMLElement);
    await settle();
    expect(byId("conflict-dialog")?.textContent).toContain("Their words");
    expect(byId("conflict-mine")?.getAttribute("aria-disabled")).not.toBe("true");
  });
});

const FILE = mediaRow().id as string;
const sharedFile = () => ({
  media: [{ position: 0, media_id: FILE, alt_text: null, crop: null }],
  post_type: "image",
});

// A saved post on two channels that share one file, whose next save the server refuses once.
const edit = async (refuse: () => Response) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const drafts = [
    variantRow(CH.short, "Draft one", sharedFile()),
    variantRow(CH.bytes, "Draft one", sharedFile()),
  ];
  let patches = 0;
  const opened = await open((call) => {
    if (call.method === "PATCH") return ++patches === 1 ? refuse() : patched();
    if (call.path === `media/${FILE}`) return json({ data: mediaRow({ file_name: "tall.png" }) });
    return call.method === "GET" && call.path === `posts/${POST}` ? detailOf(drafts) : undefined;
  }, `/w/w1/posts/${POST}/edit`);
  await write("Changed words");
  await after(2000);
  await settle();
  return opened;
};
const checks = () => byId("composer-checks")?.textContent?.replace(/[\u2068\u2069]/g, "");
const unsaid = () => {
  expect(checks()).toContain("Your latest changes are not saved.");
  expect(checks()).not.toContain("Nothing stops");
};

describe("a refused save says why", () => {
  it("names the refused file and takes it from that channel alone", async () => {
    const details = { reason: "media_unavailable", rule: "unsupported_type", media_id: FILE };
    const { stub } = await edit(() =>
      refusal("unprocessable_content", 422, { ...details, channel_id: CH.short }),
    );
    unsaid();
    expect(checks()).toContain("tall.png cannot be sent to Short One.");
    expect(checks()).toContain("This file type is not supported.");
    await write("Later words");
    unsaid();

    // Once, in the checks, and the live region holds words only.
    expect(allById("save-failure")).toHaveLength(1);
    expect(allById("save-remove")).toHaveLength(1);
    expect(byId("composer-checks")?.contains(byId("save-failure"))).toBe(true);
    expect(byId("save-remove")?.closest('[role="status"]')).toBeNull();
    expect(byId("composer-checks")?.querySelector('[role="status"] button')).toBeNull();

    await click(byId("save-remove") as HTMLElement);
    await after(2000);
    await settle();
    expect(document.activeElement?.id).toBe("composer-checks");
    const body = callsOf(stub, "PATCH", `/posts/${POST}`).at(-1)?.body as {
      draft: { variants: { channel_id: string; text: string; media: unknown[] }[] };
    };
    expect(body.draft.variants.map((one) => [one.channel_id, one.text, one.media.length])).toEqual([
      [CH.short, "Later words", 0],
      [CH.bytes, "Later words", 1],
    ]);
    expect(byId("save-failure")).toBeNull();
    expect(checks()).toContain("Nothing stops");
  });
});

describe("what clears a refused save", () => {
  const patchedMedia = (stub: Awaited<ReturnType<typeof edit>>["stub"]) => {
    const body = callsOf(stub, "PATCH", `/posts/${POST}`).at(-1)?.body as {
      draft: { variants: { media: unknown[] }[] };
    };
    return body.draft.variants.map((one) => one.media.length);
  };

  it("takes a file that is gone from every channel", async () => {
    const details = { reason: "media_unavailable", media_id: FILE, channel_id: CH.short };
    const { stub } = await edit(() => refusal("unprocessable_content", 422, details));
    expect(byId("save-remove")?.textContent).toBe("Remove the file");
    await click(byId("save-remove") as HTMLElement);
    await after(2000);
    await settle();
    expect(patchedMedia(stub)).toEqual([0, 0]);
    expect(byId("save-failure")).toBeNull();
  });

  it("drops the refusal when the change that was refused is undone", async () => {
    const { stub } = await edit(() => refusal("unprocessable_content", 422));
    await write("Draft one");
    await after(2000);
    await settle();
    expect(byId("save-failure")).toBeNull();
    expect(checks()).toContain("Nothing stops");
    expect(callsOf(stub, "PATCH", `/posts/${POST}`)).toHaveLength(1);
  });

  it("offers Save again when the server failed, and saves on the press", async () => {
    const { stub } = await edit(() => refusal("internal_error", 500));
    unsaid();
    expect(allById("save-retry")).toHaveLength(1);
    await click(byId("save-retry") as HTMLElement);
    await settle();
    expect(callsOf(stub, "PATCH", `/posts/${POST}`)).toHaveLength(2);
    expect(byId("save-failure")).toBeNull();
    expect(document.activeElement?.id).toBe("composer-checks");
  });

  it("says in general words what it cannot name, and offers no save of the same again", async () => {
    await edit(() => refusal("unprocessable_content", 422));
    unsaid();
    expect(byId("save-failure")?.textContent).toContain("This cannot be saved as it is.");
    expect(byId("save-retry")).toBeNull();
    await write("More words");
    unsaid();
  });
});
