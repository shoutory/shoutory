import { i18n } from "@lingui/core";
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  settle,
  type,
} from "../../../test/support/app";
import {
  DECIDED,
  EDIT_ID,
  ended,
  REQUEST_ID,
  SHELL,
  stubPortal,
  WAITING,
} from "../../../test/support/portal";

afterEach(closeApp);

const cards = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[data-testid="portal-card"]')];
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;

describe("a video in the client's waiting list", () => {
  it("shows a still of it, hidden from a screen reader, and nothing when that fails too", async () => {
    stubPortal();
    const { host } = await openApp("/portal");
    const fails = (selector: string) =>
      act(() => {
        host.querySelector(selector)?.dispatchEvent(new Event("error"));
      });
    const thumb = host.querySelector("img")?.getAttribute("src") ?? "";
    await fails("img");
    const video = host.querySelector("video");
    expect([
      video?.getAttribute("src"),
      video?.muted,
      video?.hasAttribute("controls"),
      video?.getAttribute("aria-hidden"),
    ]).toEqual([thumb.replace(/thumb$/, "stripped#t=0.1"), true, false, "true"]);
    await fails("video");
    expect(host.querySelector("img, video")).toBeNull();
  });
});

describe("the client's waiting list", () => {
  it("groups posts by day with a count, shows channels and a kind, and offers selection only on posts to publish", async () => {
    stubPortal();
    const { host } = await openApp("/portal");
    expect(host.querySelector("h1")?.textContent).toBe("Waiting for you");
    expect(host.querySelector("h2")?.textContent).toContain("(2)");
    expect(cards(host)).toHaveLength(2);
    expect(cards(host)[0]?.textContent).toContain("Acme Page");
    expect(cards(host)[1]?.textContent).toContain("Change to a published post");
    expect(cards(host).map((card) => card.querySelectorAll('input[type="checkbox"]').length)).toEqual([1, 0]);
    expect(host.querySelector("img")?.getAttribute("src")).toMatch(/^\/api\/portal\/media\/[^/]+\/thumb$/);
    expect(host.textContent).toContain("We record the date and the IP address of your decision");
  });

  it("offers no selection on a post that still has an open comment", async () => {
    stubPortal({
      waiting: () => json({ data: [{ ...WAITING[0], open_comments: 2 }], meta: { next_cursor: null } }),
    });
    const { host } = await openApp("/portal");
    expect(cards(host)).toHaveLength(1);
    expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  });

  it("says nothing waits, in positive words, when the list is empty", async () => {
    stubPortal({ waiting: () => json({ data: [], meta: { next_cursor: null } }) });
    const { host } = await openApp("/portal");
    expect(host.textContent).toContain("Nothing to review right now");
  });

  it("approves the selected posts only after the answer, with the name and email typed in the dialog", async () => {
    let answer: (response: Response) => void = () => undefined;
    const stub = stubPortal({ bulk: () => new Promise<Response>((resolve) => (answer = resolve)) });
    const { host } = await openApp("/portal");
    click(host.querySelector('input[type="checkbox"]') as HTMLElement);
    click(byText(host, "button", "Approve selected (1)"));
    await settle();
    type(dialog().querySelector('input[name="email"]') as HTMLInputElement, "client@example.test");
    click(dialog().querySelector('[data-testid="identity-confirm"]') as HTMLElement);
    await settle();
    expect(dialog().querySelector('[data-testid="identity-confirm"]')?.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(host.textContent).not.toContain("approved.");
    await act(async () =>
      answer(json({ data: { results: [{ request_id: REQUEST_ID, outcome: "approved" }] } })),
    );
    const [call] = callsTo(stub, "POST", "/api/portal/review/bulk-approve");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      request_ids: [REQUEST_ID],
      name: "Client One",
      email: "client@example.test",
    });
    expect(host.textContent).toContain("1 approved. 0 not changed");
    expect(callsTo(stub, "GET", "/api/portal/review").length).toBeGreaterThan(1);
  });
});

describe("what the client approved that has not gone out", () => {
  const approved = (held: boolean) => ({ ...WAITING[0], decision: "approve", held });

  it("is a second group with the date of each post, and On hold where it is", async () => {
    stubPortal({
      unsent: () =>
        json({
          data: [approved(true), { ...approved(false), request_id: EDIT_ID }],
          meta: { next_cursor: null },
        }),
    });
    const { host } = await openApp("/portal");
    const group = host.querySelector('[data-testid="portal-unsent"]') as HTMLElement;
    expect(group.querySelector("h2")?.textContent).toContain("Approved, not sent yet");
    const rows = cards(group);
    expect(rows.map((row) => row.textContent?.includes("On hold"))).toEqual([true, false]);
    expect(rows[0]?.textContent).toContain("2099");
    expect(group.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  });

  it("reloads both lists after a bulk approval", async () => {
    let done = false;
    stubPortal({
      unsent: () => json({ data: done ? [approved(false)] : [], meta: { next_cursor: null } }),
      bulk: () => {
        done = true;
        return json({ data: { results: [{ request_id: REQUEST_ID, outcome: "approved" }] } });
      },
    });
    const { host } = await openApp("/portal");
    expect(host.querySelector('[data-testid="portal-unsent"]')).toBeNull();
    click(host.querySelector('input[type="checkbox"]') as HTMLElement);
    click(byText(host, "button", "Approve selected (1)"));
    await settle();
    type(dialog().querySelector('input[name="email"]') as HTMLInputElement, "client@example.test");
    click(dialog().querySelector('[data-testid="identity-confirm"]') as HTMLElement);
    await settle();
    await settle();
    expect(cards(host.querySelector('[data-testid="portal-unsent"]') as HTMLElement)).toHaveLength(1);
  });

  it("is not there when nothing was approved and is still to go out", async () => {
    stubPortal();
    const { host } = await openApp("/portal");
    expect(host.querySelector('[data-testid="portal-unsent"]')).toBeNull();
  });

  it("says when it cannot be read, and leaves the waiting list in place", async () => {
    stubPortal({ unsent: () => refusal("internal_error", 500) });
    const { host } = await openApp("/portal");
    await settle();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(cards(host)).toHaveLength(2);
  });
});

describe("the client's history", () => {
  it("lists the decisions of this link with their dates", async () => {
    stubPortal();
    const { host } = await openApp("/portal/decided");
    const rows = [...host.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(DECIDED.length);
    expect(rows[0]?.textContent).toContain("Approved");
    expect(rows[0]?.textContent).toContain("2099");
  });
});

describe("the client shell", () => {
  it("follows the contact's language and direction, and offers no way into the app", async () => {
    stubPortal({ header: () => json({ data: { ...SHELL, locale: "ar" } }) });
    // The catalogue of the contact's language is loaded after the shell, so the test waits for the switch itself.
    const switched = new Promise<void>((resolve) => {
      const off = i18n.on("change", () => {
        if (i18n.locale !== "ar") return;
        off();
        resolve();
      });
    });
    const { host } = await openApp("/portal");
    await act(async () => switched);
    expect(document.documentElement.dir).toBe("rtl");
    expect(host.textContent).toContain("بانتظارك");
    expect(host.querySelectorAll('a[href^="/w/"], a[href="/sign-in"]')).toHaveLength(0);
  });

  it("keeps the language the client chose over the contact's stored one", async () => {
    const speaks = (wanted: string) =>
      new Promise<void>((resolve) => {
        const off = i18n.on("change", () => {
          if (i18n.locale !== wanted) return;
          off();
          resolve();
        });
      });
    stubPortal();
    const first = await openApp("/portal");
    const chosen = speaks("ar");
    click(first.host.querySelector('[data-testid="portal-language"]') as HTMLElement);
    await act(async () => chosen);
    // A reload keeps what the browser stored, which the teardown of a test empties.
    const kept = Array.from({ length: localStorage.length }, (_, at) => {
      const key = String(localStorage.key(at));
      return [key, String(localStorage.getItem(key))] as const;
    });
    closeApp();
    for (const [key, value] of kept) localStorage.setItem(key, value);
    stubPortal();
    const { host } = await openApp("/portal");
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
    expect(document.documentElement.dir).toBe("rtl");
    expect(host.textContent).toContain("بانتظارك");
  });

  it("says plainly that the link is no longer active when the session has ended", async () => {
    stubPortal({ header: ended });
    const { host } = await openApp("/portal");
    expect(host.textContent).toContain("This link is no longer active");
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });
});
