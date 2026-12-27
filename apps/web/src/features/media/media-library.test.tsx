import { REJECT_REASONS } from "@shoutory/core/media";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Api,
  CONNECT_WS,
  click,
  closeApp,
  json,
  mediaPage,
  mediaRow,
  openApp,
  press,
  refusal,
  roleOf,
  settle,
  stubApi,
  type,
  uuidWorkspaces,
} from "../../../test/support/app";
import { choose, until } from "../../../test/support/files";
import { mouseDown, mouseUp } from "../../../test/support/pointer";

afterEach(() => {
  closeApp();
  vi.useRealTimers();
});

const PATH = `/w/${CONNECT_WS}/media`;
const idOf = (n: number) => `0190a000-0000-7000-8000-00000000f${String(n).padStart(3, "0")}`;
const row = (n: number, change: Record<string, unknown> = {}) =>
  mediaRow({ id: idOf(n), file_name: `photo-${n}.png`, ...change });

const all = (host: ParentNode, id: string) => [
  ...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const byId = (host: ParentNode, id: string) => all(host, id)[0] ?? null;
const tiles = (host: ParentNode) => all(host, "media-tile");
const tile = (host: ParentNode, n: number) => tiles(host).find((one) => one.dataset.mediaId === idOf(n));
const part = (host: ParentNode, n: number, id: string) => {
  const found = tile(host, n);
  return found ? byId(found, id) : null;
};
const stateOf = (host: ParentNode) => byId(host, "media-state")?.dataset.state;

async function visit(api: Api = {}, locale: "en" | "ar" = "en") {
  const stub = stubApi({ workspaces: uuidWorkspaces(), ...api });
  const opened = await openApp(PATH, locale);
  await settle();
  return { stub, ...opened };
}
const listOf = (...rows: unknown[]): Api => ({ mediaList: () => mediaPage(rows) });
const listCalls = (stub: ReturnType<typeof stubApi>) =>
  stub.mock.calls
    .map(([url]) => new URL(url, "http://same-origin.invalid"))
    .filter((url) => url.pathname.endsWith("/media"));
function deferred() {
  let release: (answer: Response) => void = () => undefined;
  const promise = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { answer: () => promise, release };
}

describe("the line that says what the workspace's files use", () => {
  const MB = 1024 * 1024;
  const usage = (used: number, max: number | null) => () =>
    json({ data: { used_bytes: used * MB, max_bytes: max === null ? null : max * MB } });
  const line = (host: ParentNode) => byId(host, "media-usage");

  it.each([
    ["under the cap", usage(10, 100), "ok", /10.*100/],
    ["near the cap", usage(95, 100), "near", /95.*100/],
    ["at the cap", usage(100, 100), "full", /full, so new files are refused/],
    ["over the cap", usage(120, 100), "full", /full, so new files are refused/],
    ["with no cap", usage(10, null), "no-cap", /10/],
  ])("reads %s", async (_name, workspaceStorage, state, words) => {
    const { host } = await visit({ ...listOf(row(1)), workspaceStorage });
    expect(line(host)?.dataset.state).toBe(state);
    expect(line(host)?.textContent).toMatch(words);
  });

  it("is not there for who may not manage the settings", async () => {
    const { host, stub } = await visit({
      ...listOf(row(1)),
      workspaces: roleOf("editor"),
      workspaceStorage: usage(10, 100),
    });
    expect(line(host)).toBeNull();
    expect(stub.mock.calls.filter(([url]) => String(url).endsWith("/storage"))).toHaveLength(0);
  });
});

describe("the media library tiles", () => {
  it.each<[string, Record<string, unknown>, "thumb" | "image" | "video", string]>([
    ["a ready image with a ready thumbnail", {}, "thumb", "ready"],
    ["an image whose name ends in .MP4", { file_name: "clip.MP4" }, "thumb", "ready"],
    ["a ready image whose thumbnail is pending", { derivatives: { thumb: "pending" } }, "image", "ready"],
    ["a processing image", { state: "processing", derivatives: {} }, "image", "processing"],
    ["a scanning image", { state: "scanning", derivatives: {} }, "image", "scanning"],
    [
      "a rejected image",
      { state: "rejected", reject_reason: "corrupt", derivatives: {} },
      "image",
      "rejected",
    ],
    ["a ready video", { mime: "video/mp4", file_name: "clip.png", duration_ms: 4000 }, "video", "ready"],
  ])("%s", async (_name, change, look, state) => {
    const { host } = await visit(listOf(row(1, change)));
    expect(part(host, 1, "tile-name")?.textContent).toContain(String(change.file_name ?? "photo-1.png"));
    expect(part(host, 1, "tile-state")?.dataset.state).toBe(state);
    const thumb = part(host, 1, "tile-thumb") as HTMLImageElement | null;
    expect(thumb?.getAttribute("src") ?? null).toBe(
      look === "thumb" ? `/api/v1/workspaces/${CONNECT_WS}/media/${idOf(1)}/derivatives/thumb` : null,
    );
    expect(part(host, 1, "tile-icon")?.dataset.kind ?? null).toBe(look === "thumb" ? null : look);
  });

  it.each([
    ...REJECT_REASONS.map((reason) => ["rejected", reason] as const),
    ...(["pending_upload", "uploaded", "scanning", "processing", "ready"] as const).map(
      (state) => [state, null] as const,
    ),
  ])("%s %s has a word in English and in Arabic, never the code", async (state, reason) => {
    for (const [locale, script] of [
      ["en", /^[^؀-ۿ]+$/],
      ["ar", /[؀-ۿ]/],
    ] as const) {
      const { host } = await visit(listOf(row(1, { state, reject_reason: reason, derivatives: {} })), locale);
      const said = reason === null ? ["tile-state"] : ["tile-state", "tile-reason"];
      const texts = said.map((testId) => part(host, 1, testId)?.textContent ?? "");
      expect(texts.every((text) => script.test(text) && !text.includes(reason ?? state))).toBe(true);
      expect(part(host, 1, "tile-reason")?.dataset.reason).toBe(reason ?? undefined);
      closeApp();
    }
  });

  it("a state or a reason the page does not know shows the general words, never the code", async () => {
    const { host } = await visit(
      listOf(
        row(1, { state: "rejected", reject_reason: "brand_new_reason" }),
        row(2, { state: "quarantined" }),
      ),
    );
    expect(part(host, 1, "tile-reason")?.dataset.reason).toBe("unknown");
    expect(part(host, 2, "tile-state")?.dataset.state).toBe("unknown");
    expect(host.textContent).not.toMatch(/brand_new_reason|quarantined/);
  });
});

describe("pressing a tile", () => {
  const chosen = (host: ParentNode) => tiles(host).map((one) => one.getAttribute("aria-selected") === "true");
  const open = async (before: number[]) => {
    const opened = await visit(listOf(row(1), row(2)));
    for (const n of before) {
      await click(part(opened.host, n, "tile-select")?.querySelector("input") as HTMLElement);
    }
    const link = part(opened.host, 1, "tile-link") as HTMLElement;
    return { ...opened, link, name: link.firstElementChild as Element };
  };
  const opensFirst = `${PATH}/${idOf(1)}`;

  it.each([
    ["nothing selected", [], [false, false]],
    ["another file selected", [2], [false, true]],
  ])("a mouse press on a name opens the file and selects nothing, %s", async (_name, before, kept) => {
    const { host, router, name } = await open(before);
    await mouseDown(name);
    expect(chosen(host)).toEqual(kept);
    await mouseUp(name);
    await settle();
    expect(router.state.location.pathname).toBe(opensFirst);
  });

  it("Enter on a name opens the file and selects nothing", async () => {
    const { host, router, link } = await open([]);
    await act(async () => link.focus());
    await act(async () => {
      // As a browser does it: Enter on a link clicks it unless the press was taken over.
      if (
        link.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
      ) {
        expect(chosen(host)).toEqual([false, false]);
        link.click();
      }
      link.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    });
    await settle();
    expect(router.state.location.pathname).toBe(opensFirst);
  });

  it("a mouse press on the rest of a tile selects it", async () => {
    const { host } = await open([]);
    const rest = part(host, 1, "tile-state") as Element;
    await mouseDown(rest);
    await mouseUp(rest);
    expect(chosen(host)).toEqual([true, false]);
  });
});

describe("the media library page", () => {
  it.each<[string, () => Api, string]>([
    ["loading", () => ({ mediaList: deferred().answer }), "loading"],
    ["first use, nothing uploaded yet", () => listOf(), "empty"],
    ["a failed read", () => ({ mediaList: () => refusal("internal_error", 500) }), "failed"],
    ["media", () => listOf(row(1), row(2)), "list"],
  ])("%s", async (_name, api, state) => {
    const { host } = await visit(api());
    expect(stateOf(host)).toBe(state);
    expect(byId(host, "media-heading")).not.toBeNull();
    expect(byId(host, "media-retry") !== null).toBe(state === "failed");
    expect(tiles(host)).toHaveLength(state === "list" ? 2 : 0);
    expect(host.querySelector('[data-kind="first-use"] button')).toBeNull();
    expect(host.textContent).not.toContain("words the user must never see");
  });

  it("a failed read names its request id and is read again by Try again", async () => {
    let failing = true;
    const { host } = await visit({
      mediaList: () => (failing ? refusal("internal_error", 500) : mediaPage([row(1)])),
    });
    expect(host.textContent).toContain("req-42");
    failing = false;
    click(byId(host, "media-retry") as HTMLElement);
    await settle();
    expect(tiles(host)).toHaveLength(1);
  });

  it("a 403 shows the no-access page and a 401 goes to sign-in", async () => {
    const { host } = await visit({ mediaList: () => refusal("forbidden", 403) });
    expect(byId(host, "forbidden")).not.toBeNull();
    closeApp();
    const { router } = await visit({ mediaList: () => refusal("unauthenticated", 401) });
    expect(router.state.location.pathname).toBe("/sign-in");
  });

  it("the Media link in the navigation leads here", async () => {
    stubApi({ workspaces: uuidWorkspaces(), ...listOf(row(1)) });
    const { host, router } = await openApp(`/w/${CONNECT_WS}/channels`);
    await settle();
    const link = [...host.querySelectorAll<HTMLAnchorElement>("nav a")].find((one) =>
      one.getAttribute("href")?.endsWith("/media"),
    );
    click(link as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe(PATH);
  });
});

describe("kept files", () => {
  it.each([
    ["true", "true"],
    ["false", "false"],
  ])("the Kept select set to %s sends in_library=%s", async (choice, sent) => {
    const { host, stub } = await visit(listOf(row(1)));
    click(byId(host, "media-kept-filter") as HTMLElement);
    click(byId(document.body, `media-kept-filter-${choice}`) as HTMLElement);
    await settle();
    expect(listCalls(stub).at(-1)?.searchParams.get("in_library")).toBe(sent);
  });
});

describe("a sorted list", () => {
  it("shows the next page of a list whose cursor is not a file's id", async () => {
    const cursor = "eyJzIjoic2l6ZSJ9";
    const { host, stub } = await visit({
      mediaList: (query) => (query.has("cursor") ? mediaPage([row(2)]) : mediaPage([row(1)], cursor)),
    });
    click(byId(host, "media-more") as HTMLElement);
    await settle();
    expect(listCalls(stub).at(-1)?.searchParams.get("cursor")).toBe(cursor);
    expect(tiles(host)).toHaveLength(2);
  });
});

describe("searching and filtering", () => {
  const filtered = (query: URLSearchParams) =>
    query.size === 0 || query.has("cursor") ? mediaPage([row(1), row(2)], idOf(2)) : mediaPage([]);

  it.each([
    ["media-search", "q"],
    ["media-tag-filter", "tag"],
  ])("the %s field sends %s from the first page; Clear filters reads all again", async (testId, key) => {
    const { host, stub } = await visit({ mediaList: filtered });
    const search = byId(host, testId) as HTMLInputElement;
    type(search, "beach");
    press(search, "Enter");
    await settle();
    expect(listCalls(stub).at(-1)?.searchParams.get(key)).toBe("beach");
    expect(listCalls(stub).at(-1)?.searchParams.has("cursor")).toBe(false);
    expect(stateOf(host)).toBe("filtered");
    click(host.querySelector('[data-kind="filtered-out"] button') as HTMLElement);
    await settle();
    expect(listCalls(stub).at(-1)?.search).toBe("");
    expect(tiles(host)).toHaveLength(2);
  });

  it.each<[string, string, string]>([
    ["media-type", "type", "video"],
    ["media-state-filter", "state", "rejected"],
    ["media-sort", "sort", "size"],
  ])("the %s select sends %s", async (testId, key, value) => {
    const { host, stub } = await visit({ mediaList: filtered });
    click(byId(host, testId) as HTMLElement);
    click(byId(document.body, `${testId}-${value}`) as HTMLElement);
    await settle();
    expect(listCalls(stub).at(-1)?.searchParams.get(key)).toBe(value);
  });

  it("a tag on a tile filters by that tag, and pressing the active tag clears it", async () => {
    const { host, stub } = await visit({
      mediaList: (query) =>
        mediaPage(query.has("tag") ? [row(1, { tags: ["summer"] })] : [row(1, { tags: ["summer"] }), row(2)]),
    });
    click(part(host, 1, "tile-tag") as HTMLElement);
    await settle();
    expect(listCalls(stub).at(-1)?.searchParams.get("tag")).toBe("summer");
    expect(tiles(host)).toHaveLength(1);
    click(byId(host, "media-tag-active") as HTMLElement);
    await settle();
    expect(listCalls(stub).at(-1)?.searchParams.has("tag")).toBe(false);
    expect(tiles(host)).toHaveLength(2);
  });
});

describe("while filtering", () => {
  it("while a new filter loads, the old tiles stay with an Updating notice", async () => {
    const next = deferred();
    let first = true;
    const { host } = await visit({
      mediaList: () => {
        if (!first) return next.answer();
        first = false;
        return mediaPage([row(1)]);
      },
    });
    const search = byId(host, "media-search") as HTMLInputElement;
    type(search, "beach");
    press(search, "Enter");
    await settle();
    expect(tiles(host)).toHaveLength(1);
    expect(byId(host, "media-updating")).not.toBeNull();
    next.release(mediaPage([row(3)]));
    await settle();
    expect(byId(host, "media-updating")).toBeNull();
    expect(tile(host, 3)).toBeDefined();
  });

  it("a failed read under a new filter keeps the old tiles with a notice, and Try again reads it again", async () => {
    let calls = 0;
    const { host } = await visit({
      mediaList: () => {
        calls += 1;
        return calls === 2 ? refusal("internal_error", 500) : mediaPage([row(calls)]);
      },
    });
    const search = byId(host, "media-search") as HTMLInputElement;
    type(search, "beach");
    press(search, "Enter");
    await settle();
    expect(stateOf(host)).toBe("list");
    expect(tile(host, 1)).toBeDefined();
    expect(byId(host, "media-refresh-error")).not.toBeNull();
    click(byId(host, "media-refresh-retry") as HTMLElement);
    await settle();
    expect(byId(host, "media-refresh-error")).toBeNull();
    expect(tile(host, 3)).toBeDefined();
  });
});

describe("the search buttons", () => {
  it("the search has its own named, focusable button that sends it and keeps the text", async () => {
    const { host, stub } = await visit(listOf(row(1)));
    const field = byId(host, "media-search") as HTMLInputElement;
    type(field, "beach");
    const submit = byId(host, "media-search-submit") as HTMLElement;
    expect(submit.getAttribute("aria-label")).toBeNull();
    expect(submit.textContent).toBe("Search");
    expect(submit.getAttribute("tabindex")).not.toBe("-1");
    click(submit);
    await settle();
    expect(field.value).toBe("beach");
    expect(listCalls(stub).map((call) => call.searchParams.get("q"))).not.toContain("");
    expect(listCalls(stub).at(-1)?.searchParams.get("q")).toBe("beach");
  });

  it("the search clear button has a name in the page's language", async () => {
    const { host } = await visit(listOf(row(1)), "ar");
    type(byId(host, "media-search") as HTMLInputElement, "x");
    const clear = host.querySelector<HTMLButtonElement>('[data-testid="media-search-clear"]');
    expect(clear?.getAttribute("aria-label")).toBe("مسح البحث");
  });
});

describe("Show more", () => {
  it("sends the cursor, appends, drops a repeated id, and is gone after the last page", async () => {
    const { host, stub } = await visit({
      mediaList: (query) =>
        query.has("cursor") ? mediaPage([row(2), row(3)]) : mediaPage([row(1), row(2)], idOf(2)),
    });
    click(byId(host, "media-more") as HTMLElement);
    await settle();
    expect(listCalls(stub).at(-1)?.searchParams.get("cursor")).toBe(idOf(2));
    expect(tiles(host).map((one) => one.dataset.mediaId)).toEqual([idOf(1), idOf(2), idOf(3)]);
    expect(byId(host, "media-more")).toBeNull();
  });

  it("a failed next page keeps the tiles and offers Show more again", async () => {
    const { host } = await visit({
      mediaList: (query) =>
        query.has("cursor") ? refusal("internal_error", 500) : mediaPage([row(1)], idOf(1)),
    });
    click(byId(host, "media-more") as HTMLElement);
    await settle();
    expect(tiles(host)).toHaveLength(1);
    expect(byId(host, "media-more-error")).not.toBeNull();
    expect(byId(host, "media-more")).not.toBeNull();
  });

  it("a next page asked for under the old filters never joins the new filter's tiles", async () => {
    const late = deferred();
    const { host } = await visit({
      mediaList: (query) => {
        if (query.has("cursor")) return late.answer();
        return query.has("q") ? mediaPage([row(5)]) : mediaPage([row(1)], idOf(1));
      },
    });
    click(byId(host, "media-more") as HTMLElement);
    const search = byId(host, "media-search") as HTMLInputElement;
    type(search, "beach");
    press(search, "Enter");
    await settle();
    late.release(mediaPage([row(2)], idOf(2)));
    await settle();
    expect(tiles(host).map((one) => one.dataset.mediaId)).toEqual([idOf(5)]);
    expect(byId(host, "media-more")).toBeNull();
  });

  it("a page that is not the server's shape is a failed read, not an empty library", async () => {
    const { host } = await visit({
      mediaList: () => json({ data: [{ id: "x" }], meta: { next_cursor: null } }),
    });
    expect(stateOf(host)).toBe("failed");
  });
});

const registration = (init?: RequestInit) =>
  (JSON.parse(String(init?.body)) as { file_name: string }).file_name === "bad.png"
    ? refusal("service_unavailable", 503)
    : json({ data: { id: idOf(1), duplicate: false } }, 201);

const readAs = (arrived: Record<string, unknown>) =>
  Promise.resolve(json({ data: { ...row(1, { file_name: "good.png", ...arrived }), post_count: 0 } }));

// `good.png` is registered and completed once `held` lets it; `bad.png` is refused at its registration.
// `instead` answers a call in the server's place; `arrived` is how the completed file is listed.
function serverOfUploads(
  held: ReturnType<typeof deferred>,
  instead: (method: string, pathname: string, query: URLSearchParams) => Promise<Response> | undefined = () =>
    undefined,
  arrived: Record<string, unknown> = {},
) {
  const rows: unknown[] = [];
  stubApi({ workspaces: uuidWorkspaces(), mediaList: () => mediaPage(rows) });
  const inner = globalThis.fetch;
  const stub = vi.fn((path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const { pathname, searchParams } = new URL(path, "http://same-origin.invalid");
    const other = instead(method, pathname, searchParams);
    if (other) return other;
    if (method === "POST" && pathname.endsWith("/media")) return Promise.resolve(registration(init));
    if (method === "POST" && pathname.endsWith("/complete")) {
      rows.push(row(1, { file_name: "good.png", ...arrived }));
      return held.answer().then((answer) => answer.clone());
    }
    if (method === "PATCH" || (method === "GET" && pathname.endsWith(`/media/${idOf(1)}`)))
      return readAs(arrived);
    return inner(path, init);
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}

describe("uploading on the library screen", () => {
  it("shows each file's progress and failure, and lists the file that arrived as a kept one", async () => {
    const held = deferred();
    const stub = serverOfUploads(held);
    const { host } = await openApp(PATH);
    await settle();
    await choose(host, ["good.png", "bad.png"]);
    await until(() => stub.mock.calls.some(([url]) => url.endsWith("/complete")));
    expect(all(host, "upload-entry").map((entry) => entry.dataset.status)).toEqual([
      "uploading",
      "uploading",
    ]);
    expect(host.querySelectorAll("progress").length).toBeGreaterThan(0);

    held.release(json({ data: { id: idOf(1), duplicate: false } }));
    await until(() => byId(host, "upload-retry") !== null);
    await settle();
    expect(all(host, "upload-entry").map((entry) => entry.dataset.status)).toEqual(["done", "failed"]);
    expect(all(host, "upload-entry")[0]?.textContent).toContain("Sent");
    const patches = stub.mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(patches.map(([url, init]) => [url.split("/").at(-1), JSON.parse(String(init?.body))])).toEqual([
      [idOf(1), { in_library: true }],
    ]);
    expect(tiles(host).map((one) => one.dataset.mediaId)).toEqual([idOf(1)]);
  });
});

describe("a thumbnail of the library that fails to load", () => {
  it("gives its place to the file's icon", async () => {
    const { host } = await visit({ mediaList: () => mediaPage([row(1)]) });
    act(() => {
      part(host, 1, "tile-thumb")?.dispatchEvent(new Event("error"));
    });
    expect(part(host, 1, "tile-thumb")).toBeNull();
    expect(part(host, 1, "tile-icon")?.dataset.kind).toBe("image");
  });
});

describe("leaving while a file is uploading", () => {
  it("warns before the page is left while a file is being sent, and no longer once it is done", async () => {
    const held = deferred();
    const stub = serverOfUploads(held);
    const { host, router } = await openApp(PATH);
    await settle();
    await choose(host, ["good.png"]);
    await until(() => stub.mock.calls.some(([url]) => url.endsWith("/complete")));
    const reload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const leave = () => act(async () => void router.navigate(`/w/${CONNECT_WS}/channels`));
    expect(reload()).toBe(true);

    await leave();
    await click(byId(document.body, "upload-leave-stay") as HTMLElement);
    expect(router.state.location.pathname).toBe(PATH);

    held.release(json({ data: { id: idOf(1), duplicate: false } }));
    await until(() => all(host, "upload-entry")[0]?.dataset.status === "done");
    await settle();
    expect(reload()).toBe(false);
    await leave();
    await settle();
    expect(router.state.location.pathname).toBe(`/w/${CONNECT_WS}/channels`);
  });

  it("goes where the person asked when the upload ends while the question is open", async () => {
    const held = deferred();
    const stub = serverOfUploads(held);
    const { host, router } = await openApp(PATH);
    await settle();
    await choose(host, ["good.png"]);
    await until(() => stub.mock.calls.some(([url]) => url.endsWith("/complete")));
    await act(async () => void router.navigate(`/w/${CONNECT_WS}/channels`));
    expect(byId(document.body, "upload-leave-stay")).not.toBeNull();

    held.release(json({ data: { id: idOf(1), duplicate: false } }));
    await until(() => router.state.location.pathname === `/w/${CONNECT_WS}/channels`);
  });
});

describe("an upload that fails under the leave question", () => {
  it("stays and shows the failure when the upload fails while the question is open", async () => {
    const held = deferred();
    const stub = serverOfUploads(held);
    const { host, router } = await openApp(PATH);
    await settle();
    await choose(host, ["good.png"]);
    await until(() => stub.mock.calls.some(([url]) => url.endsWith("/complete")));
    await act(async () => void router.navigate(`/w/${CONNECT_WS}/channels`));

    held.release(refusal("internal_error", 500));
    await until(() => byId(document.body, "upload-leave-stay") === null);
    await settle();
    expect(router.state.location.pathname).toBe(PATH);
    expect(all(host, "upload-entry")[0]?.dataset.status).toBe("failed");
    expect(byId(host, "upload-retry")).not.toBeNull();
  });
});

describe("what the library screen accepts to upload, and from whom", () => {
  it("says a file of another kind cannot be uploaded, and offers no retry for it", async () => {
    serverOfUploads(deferred(), (method, pathname) =>
      method === "POST" && pathname.endsWith("/media")
        ? Promise.resolve(refusal("unprocessable_content", 422, { reason: "unsupported_type" }))
        : undefined,
    );
    const { host } = await openApp(PATH);
    await settle();
    await choose(host, ["notes.pdf"]);
    await until(() => byId(host, "upload-type") !== null);
    expect(byId(host, "upload-retry")).toBeNull();
  });

  it.each([
    ["an editor", "editor", true],
    ["a Viewer", "viewer", false],
  ])("offers %s the upload: %s", async (_who, role, offered) => {
    stubApi({ workspaces: roleOf(role), mediaList: () => mediaPage([]) });
    const { host } = await openApp("/w/w1/media");
    await settle();
    expect(byId(host, "media-upload") !== null).toBe(offered);
  });
});

describe("the list after an upload on the library screen", () => {
  it("shows the new file first and keeps the pages loaded and the selection", async () => {
    serverOfUploads(arriving(), (method, pathname, query) => {
      if (method !== "GET" || !pathname.endsWith("/media")) return undefined;
      return Promise.resolve(query.has("cursor") ? mediaPage([row(3)]) : mediaPage([row(2)], idOf(2)));
    });
    const { host } = await openApp(PATH);
    await settle();
    await click(byId(host, "media-more") as HTMLElement);
    await click(part(host, 3, "tile-select")?.querySelector("input") as HTMLElement);
    await choose(host, ["good.png"]);
    await until(() => tiles(host).length === 3);
    await settle();
    expect(tiles(host).map((one) => one.dataset.mediaId)).toEqual([idOf(1), idOf(2), idOf(3)]);
    expect(tile(host, 3)?.getAttribute("aria-selected")).toBe("true");
  });

  it("does not list a file twice when the list already holds it", async () => {
    const stub = serverOfUploads(arriving(), (method, pathname) =>
      method === "GET" && pathname.endsWith("/media")
        ? Promise.resolve(mediaPage([row(2), row(1)]))
        : undefined,
    );
    const { host } = await openApp(PATH);
    await settle();
    await choose(host, ["good.png"]);
    await until(() => stub.mock.calls.some(([, init]) => init?.method === "PATCH"));
    await settle();
    expect(tiles(host).map((one) => one.dataset.mediaId)).toEqual([idOf(2), idOf(1)]);
  });
});

async function uploadOne(...given: Parameters<typeof serverOfUploads>) {
  serverOfUploads(...given);
  const { host } = await openApp(PATH);
  await settle();
  await choose(host, ["good.png"]);
  return host;
}
const arriving = () => {
  const held = deferred();
  held.release(json({ data: { id: idOf(1), duplicate: false } }));
  return held;
};
const statuses = (host: ParentNode) => all(host, "upload-entry").map((entry) => entry.dataset.status);

describe("an upload on the library screen that does not end at once", () => {
  it("says a file was not sent while offline, and sends it on the next try", async () => {
    let online = false;
    const host = await uploadOne(arriving(), (method, pathname) =>
      !online && method === "POST" && pathname.endsWith("/media")
        ? Promise.reject(new TypeError("offline"))
        : undefined,
    );
    await until(() => byId(host, "upload-retry") !== null);
    expect([statuses(host), tiles(host).length]).toEqual([["failed"], 0]);
    online = true;
    await click(byId(host, "upload-retry") as HTMLElement);
    await until(() => tiles(host).length === 1);
    expect(statuses(host)).toEqual(["done"]);
  });
});

describe("an upload to a storage address the browser cannot reach", () => {
  it.each([
    ["offline", new TypeError("offline")],
    ["timed out", new DOMException("the time ran out", "TimeoutError")],
  ])(
    "says a file was not sent when the storage address is %s, and goes on with it",
    async (_how, failure) => {
      const calls: string[] = [];
      const storage = "https://storage.example.test/bucket/good.png";
      let reachable = false;
      const host = await uploadOne(arriving(), (method, pathname) => {
        calls.push(`${method} ${pathname}`);
        if (method === "POST" && pathname.endsWith("/media"))
          return Promise.resolve(json({ data: { id: idOf(1), duplicate: false, url: storage } }, 201));
        if (method !== "PUT") return undefined;
        return reachable ? Promise.resolve(new Response(null)) : Promise.reject(failure);
      });
      await until(() => byId(host, "upload-retry") !== null);
      expect(statuses(host)).toEqual(["failed"]);
      reachable = true;
      await click(byId(host, "upload-retry") as HTMLElement);
      await until(() => tiles(host).length === 1);
      expect(statuses(host)).toEqual(["done"]);
      expect(
        calls.filter((call) => call.startsWith("POST") && call.endsWith("/media")),
        "one registration",
      ).toHaveLength(1);
    },
  );
});

describe("an upload on the library screen that is still being worked on", () => {
  it("says a file is still being prepared, and then that it is ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A turn of the faked clock also lets the real digest of the file go on.
    const turn = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    let reads = 0;
    const answerOf = (state: string) =>
      Promise.resolve(json({ data: { ...row(1, { state }), post_count: 0 } }));
    const host = await uploadOne(
      arriving(),
      (method, pathname) => {
        if (method !== "GET" || !pathname.endsWith(`/media/${idOf(1)}`)) return undefined;
        reads += 1;
        return answerOf(reads === 1 ? "processing" : "ready");
      },
      { state: "processing", derivatives: {} },
    );
    for (let n = 0; n < 500 && tiles(host).length !== 1; n += 1) await turn(1);
    expect(part(host, 1, "tile-state")?.dataset.state).toBe("processing");
    await turn(3000);
    expect(part(host, 1, "tile-state")?.dataset.state).toBe("ready");
  });

  it("names the file that arrived but could not be kept, until it is kept", async () => {
    let broken = true;
    const host = await uploadOne(arriving(), (method) =>
      broken && method === "PATCH" ? Promise.resolve(refusal("service_unavailable", 503)) : undefined,
    );
    await until(() => byId(host, "media-not-kept") !== null);
    expect(byId(host, "media-not-kept")?.textContent).toContain("good.png");
    broken = false;
    await choose(host, ["good.png"]);
    await until(() => byId(host, "media-not-kept") === null);
    expect(byId(host, "media-not-kept")).toBeNull();
  });
});
