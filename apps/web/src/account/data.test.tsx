import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPassword,
  openApp,
  refusal,
  SESSION,
  settle,
  stubApi,
  type,
  WORKSPACES,
} from "../../test/support/app";

afterEach(closeApp);
afterEach(() => {
  vi.useRealTimers();
});

const PATH = "/account/data";
const row = (change: Record<string, unknown>) => ({
  id: "e1",
  state: "ready",
  reason: null,
  byte_size: 2048,
  created_at: "2026-12-01T09:00:00.000Z",
  expires_at: "2026-12-08T09:00:00.000Z",
  files: ["data.json"],
  ...change,
});
const newest = (change: Record<string, unknown>) => () => json({ data: row(change) });

async function open(api: Parameters<typeof stubApi>[0] = {}) {
  const stub = stubApi(api);
  const opened = await openApp(PATH);
  await settle();
  return { stub, ...opened };
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (id: string) => {
  const found = byTestId(id);
  if (!found) throw new Error(`no ${id}`);
  click(found);
  await settle();
};
const typed = () => {
  const found = byTestId("typed-confirm-input");
  if (!(found instanceof HTMLInputElement)) throw new Error("no confirmation field");
  return found;
};

async function askToErase() {
  await press("erasure-open");
  type(typed(), SESSION.data.user.email);
  await press("typed-confirm-submit");
}

describe("the export of a person's own data", () => {
  it("is reached from the account menu", async () => {
    stubApi();
    const { host, router } = await openApp("/account/profile");
    click(byText(host, "button", "Account"));
    await settle();
    click(byText(document.body, "a", "Your data"));
    await settle();
    expect(router.state.location.pathname).toBe(PATH);
  });

  it("asks for one and shows that it is being prepared", async () => {
    let asked = false;
    const { host, stub } = await open({
      myExport: () => json({ data: asked ? row({ state: "queued" }) : null }),
      requestMyExport: () => {
        asked = true;
        return json({ data: { id: "e1", state: "queued" } }, 201);
      },
    });
    await press("my-export-request");
    expect(callsTo(stub, "POST", "/api/v1/me/exports")).toHaveLength(1);
    expect(host.textContent).toMatch(/Being prepared/);
  });

  it.each([
    ["generating", {}, /Being prepared/],
    ["expired", {}, /expired and its files were removed/],
    ["failed", {}, /could not be built/],
    ["failed", { reason: "too_large" }, /too large to build/],
  ])("still shows %s after a reload", async (state, more, words) => {
    const { host } = await open({ myExport: newest({ state, ...more }) });
    expect(host.textContent).toMatch(words);
  });

  // The picture on the account today says nothing about what an export of last week holds.
  it.each([
    ["2026-12-01T09:00:00.000Z", ["data.json"]],
    [null, ["data.json", "avatar.webp"]],
  ])("links the files the export holds (picture set at %s)", async (avatarAt, names) => {
    const user = { ...SESSION.data.user, avatarAt };
    const { host } = await open({
      session: () => json({ data: { ...SESSION.data, user } }),
      myExport: newest({ files: names }),
    });
    const links = [...host.querySelectorAll<HTMLAnchorElement>("a[download]")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(
      names.map((name) => `/api/v1/me/exports/e1/files/${name}`),
    );
  });
});

describe("an export being prepared", () => {
  it("keeps the last answer when a poll fails, and polls again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let reads = 0;
    const state = () => (reads < 3 ? { state: "generating" } : {});
    const { host, stub } = await open({
      myExport: () => (++reads === 2 ? refusal("internal_error", 500) : json({ data: row(state()) })),
    });
    const poll = async () => {
      await vi.advanceTimersByTimeAsync(5100);
      await settle();
    };
    await poll();
    expect(callsTo(stub, "GET", "/api/v1/me/exports")).toHaveLength(2);
    expect(host.textContent).toMatch(/Being prepared/);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await poll();
    expect(host.textContent).toMatch(/Ready/);
  });
});

describe("the limit of exports", () => {
  it("says in words that the limit of 20 is reached", async () => {
    const { host } = await open({ requestMyExport: () => refusal("limit_reached", 409) });
    await press("my-export-request");
    expect(host.textContent).toMatch(/already have 20 exports/);
  });
});

describe("erasing the account", () => {
  it("names what is deleted and what stays, and that there is no way back", async () => {
    const { host } = await open();
    const stays = /posts in a workspace you share stay there/i;
    for (const words of [/memberships/, stays, /35 days/, /cannot be undone/]) {
      expect(host.textContent).toMatch(words);
    }
    expect(host.textContent).not.toContain("is deleted with it");
  });
});

describe("the personal workspace in an erasure", () => {
  const withPersonal = () => {
    const own = { id: "w9", organization_id: "o9", name: "Mine", organization_type: "personal" };
    return json({ data: [...WORKSPACES, { ...WORKSPACES[0], ...own }], meta: { next_cursor: null } });
  };
  const plain = () => (document.body.textContent ?? "").replace(/[\u2068\u2069]/g, "");

  it.each([
    [
      "en",
      "Mine is deleted with it: its posts, files and channels. What is already live on the networks stays there.",
    ],
    ["ar", "وتُحذف معه مساحة العمل Mine بمنشوراتها وملفاتها وقنواتها. وما نُشر على الشبكات يبقى عليها."],
  ] as const)("names the personal workspace that goes with the account, in %s", async (locale, words) => {
    stubApi({ workspaces: withPersonal });
    await openApp(PATH, locale);
    await settle();
    expect(plain().split(words)).toHaveLength(2);
    await press("erasure-open");
    expect(plain().split(words)).toHaveLength(3);
  });
});

describe("a personal workspace somebody else is in", () => {
  const personal = () => {
    const change = { organization_type: "personal", role: "owner", name: "Mine" };
    return json({ data: [{ ...WORKSPACES[0], ...change }], meta: { next_cursor: null } });
  };
  const member = (id: string) => ({ user_id: id, name: id, email: `${id}@example.test`, role_key: "owner" });

  it.each([
    ["is not named, since the account cannot take it", ["u1", "u2"], false],
    ["is named while its owner is alone in it", ["u1"], true],
  ])("%s", async (_title, ids, named) => {
    stubApi({
      workspaces: personal,
      members: () => json({ data: ids.map(member), meta: { next_cursor: null } }),
    });
    await openApp(PATH);
    await settle();
    expect((document.body.textContent ?? "").includes("is deleted with it")).toBe(named);
  });

  // The account can be erased before the list arrives, so what may go with it is said from the start.
  it("is named while its members are still being read", async () => {
    stubApi({ workspaces: personal, members: () => new Promise<Response>(() => undefined) });
    await openApp(PATH);
    await settle();
    await press("erasure-open");
    expect((document.body.textContent ?? "").split("is deleted with it")).toHaveLength(3);
  });
});

describe("asking to be erased", () => {
  it("asks for the address to be typed, then for the password, then says it was asked for", async () => {
    const { host, stub } = await open(
      needsPassword("eraseMe", () => json({ data: { id: "r1", state: "queued" } }, 201)),
    );
    await press("erasure-open");
    await press("typed-confirm-submit");
    expect(callsTo(stub, "POST", "/api/v1/me/erasure")).toHaveLength(0);
    type(typed(), SESSION.data.user.email);
    await press("typed-confirm-submit");
    await confirmPassword();
    const [, sent] = callsTo(stub, "POST", "/api/v1/me/erasure").at(-1) ?? [];
    expect(sent?.body).toBe(JSON.stringify({ confirm: true }));
    expect(new Headers(sent?.headers).get("idempotency-key")).toBeTruthy();
    expect(byTestId("erasure-queued")?.textContent).toMatch(/within a minute/);
    expect(host.textContent).not.toMatch(/was erased|has been erased/i);
    expect(byTestId("erasure-open")).toBeNull();
  });

  it("keeps its status region in place for the answer, and moves the focus to the page", async () => {
    const { host } = await open();
    const status = byTestId("erasure-queued");
    expect([status?.getAttribute("role"), status?.textContent]).toEqual(["status", ""]);
    await askToErase();
    expect(byTestId("erasure-queued")).toBe(status);
    expect(status?.textContent).toMatch(/within a minute/);
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector("main")));
  });

  it.each([
    ["sole_owner", /only Owner/],
    ["last_admin", /last admin/],
  ])("says %s in words and erases nothing", async (reason, words) => {
    await open({ eraseMe: () => refusal("conflict", 409, { reason }) });
    await askToErase();
    expect(document.body.textContent).toMatch(words);
    expect(byTestId("erasure-queued")?.textContent).toBe("");
  });
});
