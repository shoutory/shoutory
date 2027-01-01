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
import { COMMENTS, REQUEST_ID, requestView, stubPortal } from "../../../test/support/portal";

afterEach(closeApp);

const PATH = `/portal/r/${REQUEST_ID}`;
const BASE = `/api/portal/review/${REQUEST_ID}`;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const bodyOf = (stub: ReturnType<typeof stubPortal>, part: string) =>
  JSON.parse(String(callsTo(stub, "POST", part)[0]?.[1]?.body));
const fill = (name: string, text: string) =>
  type(dialog()?.querySelector(`input[name="${name}"]`) as HTMLInputElement, text);
const typeInto = (field: HTMLElement, text: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  act(() => {
    setter?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const APPROVED = {
  decision: "approve",
  comment: null,
  decided_at: "2099-06-01T09:00:00.000Z",
  claimed_name: "A",
};

describe("a post in the client's review", () => {
  it("shows the text as plain text and a link with the safe relation, and the schedule with its zone", async () => {
    stubPortal();
    const { host } = await openApp(PATH);
    const text = host.querySelector("[data-variant-text]") as HTMLElement;
    expect(text.textContent).toContain("<script>alert(1)</script>");
    expect(text.querySelector("script")).toBeNull();
    const link = text.querySelector("a") as HTMLAnchorElement;
    expect([link.getAttribute("href"), link.getAttribute("rel")]).toEqual([
      "https://example.test/launch",
      "noopener noreferrer nofollow",
    ]);
    expect(host.textContent).toContain("This will go to");
    expect(host.textContent).toContain("UTC");
  });

  it("shows the post and its first comments together, never the post alone", async () => {
    stubPortal({ comments: () => new Promise<Response>(() => undefined) as unknown as Response });
    const { host } = await openApp(PATH);
    await settle();
    expect([host.querySelector("[data-variant-text]"), byId("portal-decide")]).toEqual([null, null]);
  });

  it.each([
    ["the comments", { comments: () => refusal("internal_error", 500) }, true],
    ["the post", { view: () => refusal("internal_error", 500) }, false],
  ])("never holds a placeholder for good when %s cannot be read", async (_name, api, postShown) => {
    stubPortal(api);
    const { host } = await openApp(PATH);
    await settle();
    expect([
      host.querySelector('[aria-busy="true"]'),
      host.querySelector('[role="alert"]') !== null,
      host.querySelector("[data-variant-text]") !== null,
    ]).toEqual([null, true, postShown]);
  });

  it.each([
    ["no alt text", null],
    ["an empty alt text", ""],
  ])("says No alt text in view for a medium with %s", async (_title, alt) => {
    const base = requestView().variants[0] as Record<string, unknown>;
    const media = { media_id: "0190a000-0000-7000-8000-0000000000e1", alt_text: alt };
    stubPortal({ view: () => json({ data: requestView({ variants: [{ ...base, media: [media] }] }) }) });
    const { host } = await openApp(PATH);
    expect(host.querySelector('[data-testid="portal-variant"]')?.textContent).toContain("No alt text");
  });
});

describe("a post in the client's review with no time", () => {
  it.each([null, "on_hold"])("is shown with no time line (send %s)", async (send) => {
    const base = requestView().variants[0] as Record<string, unknown>;
    const variants = [{ ...base, send, schedule: null }];
    stubPortal({ view: () => json({ data: requestView({ variants }) }) });
    const { host } = await openApp(PATH);
    const shown = host.querySelector('[data-testid="portal-variant"]')?.textContent ?? "";
    expect(shown).toContain("<script>alert(1)</script>");
    expect(shown).not.toMatch(/This will go to|It was planned for|UTC/);
  });
});

describe("a post in the client's review: a video", () => {
  it.each([
    [null, "Video", "This picture or video cannot be shown here."],
    ["a clip", "a clip", "a clip"],
  ])(
    "is shown as a video once it has no still picture, and in words once that fails too: alt %s",
    async (alt_text, name, words) => {
      const base = requestView().variants[0] as Record<string, unknown>;
      const clip = "0190a000-0000-7000-8000-0000000000e4";
      const media = [{ media_id: clip, alt_text }];
      stubPortal({ view: () => json({ data: requestView({ variants: [{ ...base, media }] }) }) });
      const { host } = await openApp(PATH);
      await settle();
      await act(() => {
        host.querySelector(`img[src="/api/portal/media/${clip}/thumb"]`)?.dispatchEvent(new Event("error"));
      });
      const video = host.querySelector("video");
      expect([
        video?.getAttribute("src"),
        video?.hasAttribute("controls"),
        video?.hasAttribute("playsinline"),
        video?.getAttribute("aria-label"),
      ]).toEqual([`/api/portal/media/${clip}/stripped#t=0.1`, true, true, name]);
      await act(() => {
        video?.dispatchEvent(new Event("error"));
      });
      expect(host.querySelector("video")).toBeNull();
      expect(host.textContent).toContain(words);
      // The words keep the box the picture had, at any width.
      const box = [...host.querySelectorAll("div")].find((one) => one.classList.contains("aspect-[4/3]"));
      expect([
        box?.textContent,
        box?.classList.contains("w-80"),
        box?.classList.contains("max-w-full"),
      ]).toEqual([words, true, true]);
    },
  );
});

describe("a post in the client's review: what goes with it", () => {
  it("shows the content warning, the sensitive mark and the card of a link", async () => {
    const base = requestView().variants[0] as Record<string, unknown>;
    const image = "0190a000-0000-7000-8000-0000000000e2";
    const card = {
      uri: "https://example.com/a",
      title: "Page title",
      description: "",
      image_media_id: image,
    };
    const shown = { ...base, warning: "Plot", sensitive: true, card };
    stubPortal({ view: () => json({ data: requestView({ variants: [shown] }) }) });
    await openApp(PATH);
    await settle();
    expect(byId("shown-warning")?.textContent).toContain("Plot");
    expect(byId("shown-sensitive")).not.toBeNull();
    expect(byId("link-card")?.querySelector("img")?.getAttribute("src")).toBe(
      `/api/portal/media/${image}/thumb`,
    );
  });

  const COPY = "0190a000-0000-7000-8000-0000000000e3";
  it.each([
    ["ready", true, `/api/portal/media/${COPY}/fit-9-9`],
    ["still being made", false, undefined],
  ])("says the channel gets a smaller copy that is %s", async (_title, ready, href) => {
    const base = requestView().variants[0] as Record<string, unknown>;
    const media = [{ media_id: COPY, alt_text: null, copy: { profile: "fit-9-9", ready } }];
    stubPortal({ view: () => json({ data: requestView({ variants: [{ ...base, media }] }) }) });
    await openApp(PATH);
    await settle();
    expect(byId("copy-note")?.textContent).toContain("smaller copy");
    expect(byId("copy-note")?.querySelector("a")?.getAttribute("href")).toBe(href);
  });
});

describe("a post in the client's review: its published settings and links", () => {
  it("shows every published setting, an unknown one too, and a link whole", async () => {
    const base = requestView().variants[0] as Record<string, unknown>;
    const link = "https://example.test/a/very/long/path?campaign=autumn";
    const settings = [
      { key: "embed_title", value: "Launch page" },
      { key: "embed_link", value: link },
      { key: "headline", value: "Extra words" },
      { key: "site", value: "javascript:alert(1)" },
    ];
    stubPortal({ view: () => json({ data: requestView({ variants: [{ ...base, settings }] }) }) });
    await openApp(PATH);
    await settle();
    const shown = byId("shown-settings") as HTMLElement;
    const names = [...shown.querySelectorAll("dt")].map((one) => one.textContent);
    expect(names).toEqual(["Embed title", "Embed link", "Headline", "Site"]);
    for (const words of ["Launch page", link, "Extra words", "javascript:alert(1)"])
      expect(shown.textContent).toContain(words);
    const links = [...shown.querySelectorAll("a")];
    expect(links.map((one) => [one.getAttribute("href"), one.getAttribute("rel")])).toEqual([
      [link, "noopener noreferrer"],
    ]);
  });

  it("says a link opens a new tab", async () => {
    stubPortal();
    const { host } = await openApp(PATH);
    expect(host.querySelector('[data-testid="portal-variant"] a')?.textContent).toContain(
      "(opens in a new tab)",
    );
  });
});

describe("a post in the client's review: deciding", () => {
  it("approves only after the answer, then says so and offers the undo with its end time", async () => {
    let answer: (response: Response) => void = () => undefined;
    let view = requestView();
    const stub = stubPortal({
      decide: () => new Promise<Response>((resolve) => (answer = resolve)),
      view: () => json({ data: view }),
    });
    const { host } = await openApp(PATH);
    click(byId("portal-approve") as HTMLElement);
    await settle();
    fill("email", "client@example.test");
    click(byId("identity-confirm") as HTMLElement);
    await settle();
    expect(host.textContent).not.toContain("Thank you");
    view = requestView({
      can_decide: false,
      decide_reason: "already_decided",
      undo_until: "2099-06-01T09:10:00.000Z",
      decisions: [APPROVED],
    });
    await act(async () => answer(json({ data: { outcome: "approved", request_state: "approved" } })));
    expect(bodyOf(stub, `${BASE}/decide`)).toEqual({
      decision: "approve",
      name: "Client One",
      email: "client@example.test",
    });
    expect(host.textContent).toContain("Thank you.");
    expect(host.textContent).toContain("has been told.");
    expect(host.textContent).toContain("You can take this approval back until");
    expect(host.textContent).not.toContain("start again");
    expect(byId("portal-approve")).toBeNull();
  });
});

describe("the decision on a phone", () => {
  it("stays at the bottom of the screen, whatever the length of the post", async () => {
    stubPortal({});
    await openApp(PATH);
    const bar = byId("portal-decide") as HTMLElement;
    expect([...bar.classList]).toEqual(expect.arrayContaining(["max-md:sticky", "max-md:bottom-0"]));
    // A sticky part is held inside its parent, so it has to be a child of the page itself.
    expect(bar.parentElement?.tagName).toBe("MAIN");
    // The page keeps room under what takes the focus, so the bar does not cover it.
    expect(bar.hasAttribute("data-bottom-bar")).toBe(true);
  });

  it("puts the keyboard in the note when changes are asked for, so the note is on screen", async () => {
    stubPortal({});
    await openApp(PATH);
    click(byId("portal-request-changes") as HTMLElement);
    await settle();
    expect(document.activeElement).toBe(byId("portal-changes-note"));
  });
});

describe("the page a client is on", () => {
  it("marks the current tab by fill and weight, not by a line of colour alone", async () => {
    stubPortal({});
    const { host } = await openApp("/portal");
    const current = host.querySelector('header nav a[aria-current="page"]') as HTMLElement;
    expect(current.className).toContain("aria-[current]:bg-surface-2");
    expect(current.className).toContain("aria-[current]:font-semibold");
  });
});

describe("a decision that gets no clear answer", () => {
  const UNSURE = "We could not confirm whether this was done";
  it.each([
    ["a lost answer", () => Promise.reject(new TypeError("Failed to fetch")), UNSURE],
    ["a server failure", () => refusal("internal_error", 500), UNSURE],
    ["a refusal", () => refusal("forbidden", 403), "Nothing was recorded"],
  ])("says what is known after %s", async (_name, decide, words) => {
    stubPortal({ decide });
    await openApp(PATH);
    click(byId("portal-approve") as HTMLElement);
    await settle();
    fill("email", "client@example.test");
    click(byId("identity-confirm") as HTMLElement);
    await settle();
    expect(dialog()?.textContent).toContain(words);
    if (words === UNSURE) expect(dialog()?.textContent).not.toContain("Nothing was");
  });
});

describe("a post in the client's review: changes", () => {
  it("asks for the note before changes can be sent, and sends request_changes with it", async () => {
    const stub = stubPortal();
    await openApp(PATH);
    click(byId("portal-request-changes") as HTMLElement);
    await settle();
    expect(byId("portal-request-changes")?.getAttribute("aria-disabled")).toBe("true");
    const hint = document.getElementById(
      byId("portal-request-changes")?.getAttribute("aria-describedby") ?? "",
    );
    expect(hint?.textContent).toContain("Write what should change");
    click(byId("portal-request-changes") as HTMLElement);
    await settle();
    expect(dialog()).toBeNull();
    typeInto(byId("portal-changes-note") as HTMLElement, "Shorten the second line");
    click(byId("portal-request-changes") as HTMLElement);
    await settle();
    fill("email", "client@example.test");
    click(byId("identity-confirm") as HTMLElement);
    await settle();
    expect(bodyOf(stub, `${BASE}/decide`)).toMatchObject({
      decision: "request_changes",
      note: "Shorten the second line",
    });
  });
});

describe("a post in the client's review after a decision", () => {
  it("shows a decided post without buttons, and says why the undo is over", async () => {
    stubPortal({
      view: () =>
        json({
          data: requestView({ can_decide: false, decide_reason: "already_decided", decisions: [APPROVED] }),
        }),
    });
    const { host } = await openApp(PATH);
    expect(byId("portal-decide")).toBeNull();
    expect(host.textContent).toContain("You approved this on");
    expect(host.textContent).toContain("can no longer be taken back");
  });

  it("explains that a changed post reset the review", async () => {
    stubPortal({
      view: () => json({ data: requestView({ can_decide: false, stale: true, decisions: [APPROVED] }) }),
    });
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain("Reset because the text changed");
    expect(byId("portal-decide")).toBeNull();
  });

  it("explains the reset on an approved request that a newer request replaced, with no undo and no decision", async () => {
    stubPortal({
      view: () =>
        json({
          data: requestView({
            state: "approved",
            replaced: true,
            can_decide: false,
            decide_reason: "already_decided",
            undo_until: null,
            decisions: [APPROVED],
          }),
        }),
    });
    const { host } = await openApp(PATH);
    expect(host.textContent).toContain("Reset because the text changed");
    expect([byId("portal-undo"), byId("portal-decide")]).toEqual([null, null]);
  });

  it("takes an approval back with the withdrawn copy, and names the reason when the window closed", async () => {
    let refused = true;
    const stub = stubPortal({
      view: () => json({ data: requestView({ can_decide: false, undo_until: "2099-06-01T09:10:00.000Z" }) }),
      undo: () =>
        refused
          ? refusal("conflict", 409, { reason: "undo_window_closed" })
          : json({ data: { request_id: REQUEST_ID, state: "open" } }),
    });
    const { host } = await openApp(PATH);
    click(byId("portal-undo") as HTMLElement);
    await settle();
    expect(host.textContent).toContain("Your approval can no longer be taken back");
    refused = false;
    click(byId("portal-undo") as HTMLElement);
    await settle();
    expect(callsTo(stub, "POST", `${BASE}/undo`)).toHaveLength(2);
    expect(host.textContent).toContain("Your approval is withdrawn and the review starts again");
  });
});

describe("taking back the approval of a post whose agent has ended", () => {
  it("says that no new review starts when the undo withdrew the request", async () => {
    stubPortal({
      view: () => json({ data: requestView({ can_decide: false, undo_until: "2099-06-01T09:10:00.000Z" }) }),
      undo: () => json({ data: { request_id: REQUEST_ID, state: "withdrawn" } }),
    });
    const { host } = await openApp(PATH);
    click(byId("portal-undo") as HTMLElement);
    await settle();
    expect(host.textContent).toContain(
      "Your approval is withdrawn. The post is a draft again and will not go out, and no new review starts.",
    );
    expect(host.textContent).not.toContain("the review starts again");
  });
});

const sending = (send: string, over: Record<string, unknown> = {}) =>
  requestView({
    state: "approved",
    can_decide: false,
    decide_reason: "already_decided",
    decisions: [APPROVED],
    variants: [{ ...(requestView().variants[0] as Record<string, unknown>), send }],
    ...over,
  });

describe("an approved post that has not gone out", () => {
  it("is held only with a note, and then says per channel what happened", async () => {
    let view = sending("waiting", { can_hold: true });
    const stub = stubPortal({ view: () => json({ data: view }) });
    await openApp(PATH);
    click(byId("portal-hold") as HTMLElement);
    await settle();
    expect(dialog()?.textContent).toMatch(/Only .?Acme One.? can lift the hold/);
    expect(dialog()?.textContent).toContain("only this date is held");
    expect(dialog()?.textContent).toContain("Channels that have not started will wait");
    act(() => void window.dispatchEvent(new Event("offline")));
    const confirm = byId("portal-hold-confirm") as HTMLElement;
    expect(confirm.parentElement?.textContent).toContain("You are offline");
    act(() => void window.dispatchEvent(new Event("online")));
    click(byId("portal-hold-confirm") as HTMLElement);
    await settle();
    expect(callsTo(stub, "POST", `${BASE}/hold`)).toHaveLength(0);
    expect(dialog()?.textContent).toContain("Write why this post should wait");
    typeInto(byId("portal-hold-note") as HTMLElement, "Wait for the new price");
    view = sending("on_hold", { held: true });
    click(byId("portal-hold-confirm") as HTMLElement);
    await settle();
    expect(bodyOf(stub, `${BASE}/hold`)).toEqual({ note: "Wait for the new price" });
    expect(dialog()).toBeNull();
    expect(byId("portal-hold-answer")?.textContent).toContain("Acme Page");
    expect(byId("portal-hold-answer")?.textContent).toContain("On hold");
    expect(byId("portal-hold")).toBeNull();
    expect(document.activeElement).toBe(byId("portal-hold-answer"));
  });
});

const OWN = "You cannot decide this post with this link.";

describe("a post the maker of a copied link may not decide", () => {
  it.each([
    ["with nothing else to do", {}],
    ["with a hold on offer", { can_hold: true }],
  ])("says so where the decide buttons stand, %s", async (_name, over) => {
    stubPortal({
      view: () => json({ data: requestView({ can_decide: false, decide_reason: "own_post", ...over }) }),
    });
    const { host } = await openApp(PATH);
    expect([byId("portal-decide"), host.textContent?.includes(OWN)]).toEqual([null, true]);
  });

  it("words the server's refusal of a decision the same way", async () => {
    stubPortal({ decide: () => refusal("forbidden", 403, { reason: "self_approval_forbidden" }) });
    const { host } = await openApp(PATH);
    click(byId("portal-approve") as HTMLElement);
    await settle();
    fill("email", "client@example.test");
    click(byId("identity-confirm") as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain(OWN);
    expect(host.textContent).not.toContain("Thank you");
  });
});

describe("an approved post that can no longer be held, or only be held", () => {
  it.each([
    ["on_hold", "On hold"],
    ["being_sent", "Already being sent"],
    ["not_waiting", "Not waiting to be sent"],
  ])("says %s on its channel, and no longer that it will go out", async (send, words) => {
    stubPortal({ view: () => json({ data: sending(send) }) });
    const { host } = await openApp(PATH);
    const channel = host.querySelector('[data-testid="portal-variant"]');
    expect(channel?.textContent).toContain(words);
    expect(channel?.textContent).not.toContain("This will go to");
    expect(byId("portal-hold")).toBeNull();
  });

  it("offers the hold to a client who can no longer take the approval back", async () => {
    stubPortal({ view: () => json({ data: sending("waiting", { can_hold: true }) }) });
    const { host } = await openApp(PATH);
    expect(byId("portal-hold")).not.toBeNull();
    expect(host.textContent).not.toContain("nothing more to do");
    expect(host.textContent).not.toContain("can no longer be taken back");
  });

  it("names a refusal in the client's words and keeps the note", async () => {
    stubPortal({
      view: () => json({ data: sending("waiting", { can_hold: true }) }),
      hold: () => refusal("conflict", 409, { reason: "already_being_sent" }),
    });
    await openApp(PATH);
    click(byId("portal-hold") as HTMLElement);
    await settle();
    typeInto(byId("portal-hold-note") as HTMLElement, "Too late?");
    click(byId("portal-hold-confirm") as HTMLElement);
    await settle();
    expect(dialog()?.textContent).toContain("This post is already being sent");
    expect((byId("portal-hold-note") as HTMLTextAreaElement).value).toBe("Too late?");
  });
});

describe("the client's comments", () => {
  it("lists open threads and folds the resolved ones, with the team's reply marked", async () => {
    stubPortal();
    const { host } = await openApp(PATH);
    expect(host.querySelectorAll('[data-testid="portal-comment"]')).toHaveLength(2);
    expect(byId("portal-resolved")?.textContent).toContain("Resolved (1)");
    expect(byId("portal-resolved")?.textContent).toContain("Acme One");
    expect(host.textContent).toContain("Visible to client");
  });
});

describe("a comment whose words changed", () => {
  it("says Edited on that comment alone", async () => {
    const changed = { ...COMMENTS[1], resolved: false, edited: true };
    stubPortal({ comments: () => json({ data: [COMMENTS[0], changed], meta: { next_cursor: null } }) });
    const { host } = await openApp(PATH);
    const rows = [...host.querySelectorAll('[data-testid="portal-comment"]')];
    expect(rows.map((row) => row.textContent?.includes("Edited"))).toEqual([false, true]);
  });
});

describe("a long thread of comments", () => {
  it("reads a long thread in pages: Show more asks for the next page by cursor and the button goes when none is left", async () => {
    let read = 0;
    const [first, second] = [COMMENTS[0], COMMENTS[1]];
    const stub = stubPortal({
      comments: () => {
        read += 1;
        return read === 1
          ? json({ data: [first], meta: { next_cursor: "cursor-after-first" } })
          : json({ data: [second], meta: { next_cursor: null } });
      },
    });
    const { host } = await openApp(PATH);
    expect(host.querySelectorAll('[data-testid="portal-comment"]')).toHaveLength(1);
    click(byText(host, "button", "Show more") as HTMLElement);
    await settle();
    const stillOffered = [...host.querySelectorAll("button")].some((one) =>
      one.textContent?.includes("Show more"),
    );
    expect([
      host.querySelectorAll('[data-testid="portal-comment"]').length,
      stillOffered,
      callsTo(stub, "GET", "cursor=cursor-after-first").length,
    ]).toEqual([2, false, 1]);
  });
});

describe("the client's comments in the page", () => {
  it("lets mixed-direction text pick its own direction in the post, the comments and the quote", async () => {
    stubPortal();
    const { host } = await openApp(PATH);
    const own = [
      host.querySelector("[data-variant-text]"),
      ...host.querySelectorAll('[data-testid="portal-comment"] p'),
    ];
    expect(own.length).toBeGreaterThan(1);
    expect(own.map((element) => element?.getAttribute("dir"))).toEqual(own.map(() => "auto"));
  });

  it("sends a comment on selected words with the variant's number and the quote", async () => {
    const stub = stubPortal();
    const { host } = await openApp(PATH);
    const text = host.querySelector("[data-variant-text]") as HTMLElement;
    const node = text.firstChild?.firstChild as Text;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 6);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    click(byId("portal-comment-selection") as HTMLElement);
    await settle();
    typeInto(byId("portal-comment-body") as HTMLElement, "Is this the final name?");
    click(byId("portal-comment-send") as HTMLElement);
    await settle();
    expect(bodyOf(stub, `${BASE}/comments`)).toEqual({
      body: "Is this the final name?",
      anchor: { variant: 0, start: 0, end: 6, quote: "Launch" },
    });
    expect(callsTo(stub, "GET", `${BASE}/comments`).length).toBeGreaterThan(1);
    expect(byText(host, "button", "Send comment")).toBeTruthy();
  });

  it("says the thread is full when the server refuses a comment at the cap, and keeps the text", async () => {
    stubPortal({ comment: () => refusal("limit_reached", 409, { reason: "comment_cap" }) });
    const { host } = await openApp(PATH);
    typeInto(byId("portal-comment-body") as HTMLElement, "One more thing");
    click(byId("portal-comment-send") as HTMLElement);
    await settle();
    expect(host.textContent).toContain("This post has the most comments it can hold");
    expect((byId("portal-comment-body") as HTMLTextAreaElement).value).toBe("One more thing");
  });

  it("says to select words first when nothing is selected, and sends nothing", async () => {
    const stub = stubPortal();
    const { host } = await openApp(PATH);
    window.getSelection()?.removeAllRanges();
    click(byId("portal-comment-selection") as HTMLElement);
    await settle();
    expect(host.textContent).toContain("Select the words to comment on first");
    expect(callsTo(stub, "POST", "/comments")).toHaveLength(0);
  });
});
