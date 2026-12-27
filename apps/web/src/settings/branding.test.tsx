import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callsTo,
  click,
  closeApp,
  json,
  mediaRow,
  openApp,
  refusal,
  roleOf,
  settle,
  stubApi,
  type,
} from "../../test/support/app";
import { choose, until } from "../../test/support/files";

afterEach(() => {
  closeApp();
  vi.useRealTimers();
});

const PATH = "/w/w1/settings/branding";
const LOGO = "0190a000-0000-7000-8000-00000000000a";
const COLOURS = {
  light: { primary: "#0b5fd1", on_primary: "#ffffff" },
  dark: { primary: "#8ab4ff", on_primary: "#101010" },
};
const saved = (colours: unknown) => () => json({ data: { colours, logo_media_id: LOGO } });

async function open(api: Parameters<typeof stubApi>[0] = {}, role = "owner") {
  const stub = stubApi({ workspaces: roleOf(role), brand: saved(COLOURS), ...api });
  const opened = await openApp(PATH);
  await settle();
  return { stub, ...opened };
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const field = (id: string) => {
  const found = byTestId(`branding-${id}`);
  if (!(found instanceof HTMLInputElement)) throw new Error(`no field ${id}`);
  return found;
};
const press = async (id: string) => {
  const found = byTestId(id);
  if (!found) throw new Error(`no ${id}`);
  click(found);
  await settle();
};
const sentBody = (stub: ReturnType<typeof stubApi>) =>
  JSON.parse(String(callsTo(stub, "PUT", "/branding").at(-1)?.[1]?.body));

describe("the colours of a workspace", () => {
  it("is reached from the workspace settings", async () => {
    stubApi({ workspaces: roleOf("owner") });
    const { host, router } = await openApp("/w/w1/settings/general");
    await settle();
    const link = host.querySelector<HTMLElement>('[data-testid="brand-settings-link"]');
    if (!link) throw new Error("no link");
    click(link);
    await settle();
    expect(router.state.location.pathname).toBe(PATH);
  });

  it("shows the saved values, read only, without the permission", async () => {
    const { host } = await open({}, "editor");
    expect(host.textContent).toMatch(/#0b5fd1/);
    expect(host.querySelector("main input")).toBeNull();
    expect(byTestId("brand-save")).toBeNull();
    expect(host.textContent).toMatch(/cannot change/);
  });

  it("says that a change is not saved, then that it is, and keeps the logo", async () => {
    const { host, stub } = await open();
    expect(host.textContent).not.toMatch(/Unsaved changes/);
    type(field("light_primary"), "#0a4fb0");
    await settle();
    expect(host.textContent).toMatch(/Unsaved changes/);
    await press("brand-save");
    expect(sentBody(stub)).toEqual({
      colours: { ...COLOURS, light: { ...COLOURS.light, primary: "#0a4fb0" } },
      logo_media_id: LOGO,
    });
    expect(byTestId("brand-state")?.textContent).toMatch(/Saved/);
  });

  it("goes back to no colours", async () => {
    const { stub } = await open();
    await press("brand-reset");
    expect(field("light_primary").value).toBe("");
    await press("brand-save");
    expect(sentBody(stub)).toEqual({ colours: null, logo_media_id: LOGO });
  });

  it("sends nothing while only some colours are filled in", async () => {
    const { host, stub } = await open({ brand: saved(null) });
    type(field("light_primary"), "#0a4fb0");
    await press("brand-save");
    expect(callsTo(stub, "PUT", "/branding")).toHaveLength(0);
    expect(host.textContent).toMatch(/all four/);
  });
});

const CHOSEN = "0190a000-0000-7000-8000-00000000000b";

// The chosen file is registered and completed at once, and is then read as `row` says.
function serverOfTheLogo(row: Record<string, unknown>, save?: () => Response) {
  stubApi({
    workspaces: roleOf("owner"),
    brand: saved(COLOURS),
    ...(save ? { saveBrand: save } : {}),
  });
  const inner = globalThis.fetch;
  const stub = vi.fn((path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const { pathname } = new URL(path, "http://same-origin.invalid");
    if (method === "POST" && /\/media(\/[^/]+\/complete)?$/.test(pathname))
      return Promise.resolve(json({ data: { id: CHOSEN, duplicate: false } }, 201));
    if (pathname.endsWith(`/media/${CHOSEN}`))
      return Promise.resolve(json({ data: { ...mediaRow({ id: CHOSEN, ...row }), post_count: 0 } }));
    return inner(path, init);
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}

async function chooseLogo(stub: ReturnType<typeof serverOfTheLogo>) {
  const { host } = await openApp(PATH);
  await settle();
  await choose(host, ["logo.png"]);
  await until(() => stub.mock.calls.some(([, init]) => init?.method === "PATCH"));
  await settle();
}

describe("the logo of a workspace", () => {
  it("is kept in the library once uploaded", async () => {
    const stub = serverOfTheLogo({});
    await chooseLogo(stub);
    const [, init] = stub.mock.calls.find(([, given]) => given?.method === "PATCH") ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({ in_library: true });
  });

  it.each([
    ["still in work", { state: "processing", derivatives: {} }, "brand-logo-waiting"],
    ["that could not be processed", { state: "rejected", derivatives: {} }, "brand-logo-failed"],
  ])("keeps Save waiting on a file %s, and says so", async (_what, row, words) => {
    const stub = serverOfTheLogo(row);
    await chooseLogo(stub);
    await press("brand-save");
    expect(byTestId(words)).not.toBeNull();
    expect(callsTo(stub, "PUT", "/branding")).toHaveLength(0);
  });

  it("is removed by saving none", async () => {
    const { stub } = await open();
    await press("brand-logo-remove");
    await press("brand-save");
    expect(sentBody(stub)).toEqual({ colours: COLOURS, logo_media_id: null });
  });
});

const OTHER = "0190a000-0000-7000-8000-00000000000c";

type Answer = (method: string, pathname: string, init?: RequestInit) => Promise<Response> | undefined;

/** The page's own server, with some calls answered in its place. */
function serverWith(answer: Answer, api: Parameters<typeof stubApi>[0] = {}, role = "owner") {
  stubApi({ workspaces: roleOf(role), brand: saved(COLOURS), ...api });
  const inner = globalThis.fetch;
  const stub = vi.fn((path: string, init?: RequestInit) => {
    const { pathname } = new URL(path, "http://same-origin.invalid");
    return answer(init?.method ?? "GET", pathname, init) ?? inner(path, init);
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}
const medium = (id: string, change: Record<string, unknown> = {}) =>
  Promise.resolve(json({ data: { ...mediaRow({ id, ...change }), post_count: 0 } }));

// `slow.png` becomes CHOSEN and completes when `release` is called; any other file is OTHER and completes at once.
function serverOfASlowLogo() {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = (id: string) => json({ data: { id, duplicate: false } }, 201);
  const stub = serverWith((method, pathname, init) => {
    if (method === "POST" && pathname.endsWith("/media")) {
      const { file_name } = JSON.parse(String(init?.body)) as { file_name: string };
      return Promise.resolve(done(file_name === "slow.png" ? CHOSEN : OTHER));
    }
    if (method === "POST" && pathname.endsWith(`/${CHOSEN}/complete`)) return held.then(() => done(CHOSEN));
    if (method === "POST" && pathname.endsWith("/complete")) return Promise.resolve(done(OTHER));
    const id = [CHOSEN, OTHER].find((one) => pathname.endsWith(`/media/${one}`));
    return id === undefined ? undefined : medium(id);
  });
  return { stub, release: () => release() };
}
const marked = (stub: ReturnType<typeof serverWith>, id: string) =>
  stub.mock.calls.some(([url, init]) => init?.method === "PATCH" && url.endsWith(`/media/${id}`));
const completing = (stub: ReturnType<typeof serverWith>) =>
  stub.mock.calls.some(([url]) => url.endsWith(`/${CHOSEN}/complete`));

describe("the last choice of a logo", () => {
  it.each([
    ["a later file", () => choose(document.body, ["fast.png"]), OTHER],
    ["removing the logo", () => press("brand-logo-remove"), null],
  ])("is not undone by an earlier upload that ends after %s", async (_what, later, sent) => {
    const { stub, release } = serverOfASlowLogo();
    await openApp(PATH);
    await settle();
    await choose(document.body, ["slow.png"]);
    await until(() => completing(stub));
    await later();
    if (sent !== null) await until(() => marked(stub, sent));
    release();
    await until(() => marked(stub, CHOSEN));
    await settle();
    await press("brand-save");
    expect(sentBody(stub)).toEqual({ colours: COLOURS, logo_media_id: sent });
  });
});

// The first read of the chosen file is refused; `reads` counts how often it was asked for.
function serverOfAFailedRead(code: Parameters<typeof refusal>[0], status: number) {
  let reads = 0;
  const stub = serverWith((method, pathname) => {
    if (method === "POST" && /\/media(\/[^/]+\/complete)?$/.test(pathname))
      return Promise.resolve(json({ data: { id: CHOSEN, duplicate: false } }, 201));
    if (method !== "GET" || !pathname.endsWith(`/media/${CHOSEN}`)) return undefined;
    reads += 1;
    return reads === 1 ? Promise.resolve(refusal(code, status)) : medium(CHOSEN);
  });
  return { stub, reads: () => reads };
}

describe("a way back and a way on with a chosen logo", () => {
  it("returns to the saved logo after a rejected file, and saves it with the new colours", async () => {
    const stub = serverOfTheLogo({ state: "rejected", derivatives: {} });
    await chooseLogo(stub);
    await press("brand-logo-saved");
    type(field("light_primary"), "#0a4fb0");
    await press("brand-save");
    expect(sentBody(stub)).toMatchObject({ logo_media_id: LOGO });
    expect(sentBody(stub).colours.light.primary).toBe("#0a4fb0");
    expect(byTestId("brand-logo-saved")).toBeNull();
  });

  it.each([
    [
      "reads a chosen file again after a failed read, and then lets it be saved",
      "service_unavailable",
      503,
      2,
    ],
    ["does not ask again for a chosen file that is not found", "not_found", 404, 1],
  ] as const)("%s", async (_name, code, status, asked) => {
    const { stub, reads } = serverOfAFailedRead(code, status);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A turn of the faked clock also lets the real digest of the file go on.
    const turn = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    await openApp(PATH);
    await settle();
    await choose(document.body, ["logo.png"]);
    for (let n = 0; n < 500 && reads() === 0; n += 1) await turn(1);
    await turn(3000);
    expect(reads()).toBe(asked);
    if (asked === 1) return;
    await press("brand-save");
    expect(sentBody(stub)).toEqual({ colours: COLOURS, logo_media_id: CHOSEN });
  });

  it("offers to check again once it stops reading a file that is not ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let state = "processing";
    serverWith((method, pathname) =>
      method === "GET" && pathname.endsWith(`/media/${LOGO}`)
        ? medium(LOGO, { state, derivatives: state === "ready" ? { thumb: "ready" } : {} })
        : undefined,
    );
    await openApp(PATH);
    await settle();
    for (let turn = 0; turn <= 40; turn += 1) await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(byTestId("brand-logo-check")).not.toBeNull();
    state = "ready";
    await press("brand-logo-check");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(byTestId("brand-logo")).not.toBeNull();
    expect(byTestId("brand-logo-check")).toBeNull();
  });
});

describe("what the brand screen says about its logo", () => {
  it("keeps the picture's place while the file is read", async () => {
    serverWith((method, pathname) =>
      method === "GET" && pathname.endsWith(`/media/${LOGO}`) ? new Promise(() => undefined) : undefined,
    );
    await openApp(PATH);
    await settle();
    expect(byTestId("brand-logo-box")).not.toBeNull();
  });

  it("moves to the file button after Remove, and says the logo goes on save", async () => {
    await open();
    await press("brand-logo-remove");
    expect(document.activeElement).toBe(byTestId("brand-logo-upload"));
    expect(byTestId("brand-logo-removing")?.textContent).toMatch(/when you save/);
  });

  it("tells a person who may not edit that there is no logo", async () => {
    const { host } = await open(
      { brand: () => json({ data: { colours: null, logo_media_id: null } }) },
      "editor",
    );
    expect(host.textContent).toMatch(/no logo of its own/);
  });
});

describe("a logo the server refuses", () => {
  it("says why, with the limits a logo has", async () => {
    const refused = () => refusal("unprocessable_content", 422, { reason: "logo_unsuitable" });
    const stub = serverOfTheLogo({ width: 2048 }, refused);
    await chooseLogo(stub);
    await press("brand-save");
    await until(() => byTestId("brand-logo-refused") !== null);
    expect(sentBody(stub)).toEqual({ colours: COLOURS, logo_media_id: CHOSEN });
    const said = byTestId("brand-logo-refused")?.textContent ?? "";
    expect([/PNG or JPEG/.test(said), /256/.test(said), /1024/.test(said)]).toEqual([true, true, true]);
    // The refusal is about that file, so it goes with it.
    await press("brand-logo-saved");
    expect(byTestId("brand-logo-refused")).toBeNull();
  });
});

describe("the colours a save refuses", () => {
  it("names the field that is still empty, and only that one", async () => {
    const { host, stub } = await open();
    type(field("light_on_primary"), "");
    await press("brand-save");
    expect(callsTo(stub, "PUT", "/branding")).toHaveLength(0);
    const alert = host.querySelector('p[role="alert"]')?.textContent ?? "";
    expect(alert).toMatch(/check: text on primary, light theme\./i);
  });

  it("names the pair the server refuses as too faint", async () => {
    const { host } = await open({
      saveBrand: () => refusal("unprocessable_content", 422, { reason: "contrast", pairs: "x" }),
    });
    type(field("light_primary"), "#eeeeee");
    await press("brand-save");
    expect(host.textContent).toMatch(/too faint/);
  });
});
