import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  press as key,
  openApp,
  refusal,
  roleOf,
  settle,
  stubApi,
} from "../../../../test/support/app";

// The delivery log of one endpoint: every attempt in words that claim only what is known, the receiver's answer shown
// as text, and one more attempt asked for first, with a key of its own.
const ENDPOINT = "0190a000-0000-7000-8000-0000000000e1";
const endpoint = (change: Record<string, unknown> = {}) => ({
  id: ENDPOINT,
  url: "https://hooks.customer.example.test/in",
  event_types: ["operation.published"],
  status: "active",
  consecutive_failures: 0,
  version: 3,
  overlap_until: null,
  last_response: null,
  ...change,
});

const delivery = (n: number, change: Record<string, unknown> = {}) => ({
  id: `0190a000-0000-7000-8000-00000000d${String(n).padStart(3, "0")}`,
  event_id: `0190a000-0000-7000-8000-00000000f${String(n).padStart(3, "0")}`,
  event_type: "operation.published",
  sequence: n,
  attempt: 1,
  status: "failed",
  class: "server_error",
  response_status: 503,
  excerpt: "",
  attempted_at: "2026-12-20T10:00:00.000Z",
  next_attempt_at: null,
  duration_ms: 120,
  ...change,
});

interface Setup {
  target?: Record<string, unknown> | Response;
  pages?: unknown[][];
  list?: () => Response;
  role?: string;
  send?: () => Response;
  /** What the endpoint and the list answer once a send was asked for; a held list answers when `release` is called. */
  after?: { target?: Record<string, unknown>; rows?: unknown[]; held?: boolean };
}

function stubLog(setup: Setup = {}) {
  const sent: { path: string; key: string | undefined }[] = [];
  const reads: string[] = [];
  stubApi({ workspaces: roleOf(setup.role ?? "owner") });
  const inner = globalThis.fetch;
  const pages = setup.pages ?? [[delivery(1)]];
  const held = Promise.withResolvers<void>();
  const changed = () => (sent.length > 0 ? setup.after : undefined);
  const readList = async (cursor: string | null) => {
    const at = Number(cursor ?? 0);
    reads.push(String(at));
    const next = at + 1 < pages.length ? String(at + 1) : null;
    const after = changed();
    if (after?.held) await held.promise;
    const rows = after?.rows ?? pages[at];
    return setup.list?.() ?? json({ data: rows, meta: { next_cursor: next } });
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(path, "http://same-origin.invalid");
      if (!pathname.includes("/webhook-endpoints")) return inner(path, init);
      if (init?.method === "POST") {
        const headers = init.headers as Record<string, string>;
        sent.push({ path: pathname, key: headers["Idempotency-Key"] });
        return setup.send?.() ?? json({ data: delivery(1, { ...waiting, attempt: 2 }) }, 202);
      }
      if (pathname.endsWith("/deliveries")) return readList(searchParams.get("cursor"));
      if (setup.target instanceof Response) return setup.target;
      return json({ data: endpoint({ ...setup.target, ...changed()?.target }) });
    }),
  );
  return { sent, reads, release: () => held.resolve() };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  closeApp();
});

const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const byId = (id: string) => all(id)[0] ?? null;
const must = (id: string) => byId(id) as HTMLElement;
const press = async (element: HTMLElement) => {
  click(element);
  await settle();
};
const open = (locale: "en" | "ar" = "en") => openApp(`/w/w1/settings/webhooks/${ENDPOINT}`, locale);
const dialog = () => document.querySelector('[role="dialog"]');
const confirmSend = async () => {
  await press(must("delivery-redeliver"));
  await press(must("confirm-run"));
};

const waiting = {
  status: "pending",
  class: null,
  response_status: null,
  attempted_at: null,
  duration_ms: null,
  next_attempt_at: "2026-12-20T10:00:30.000Z",
};
const unanswered = (name: string) => ({ class: name, response_status: null });

describe("an attempt in the log", () => {
  it.each([
    ["waiting", waiting, "Waiting", null],
    ["delivered", { status: "delivered", class: "delivered", response_status: 200 }, "Delivered", null],
    ["cancelled", { ...waiting, status: "cancelled", next_attempt_at: null }, "Cancelled", null],
    ["refused by the receiver", { class: "client_error", response_status: 410 }, "Failed", "(4xx) 410"],
    ["a receiver error", {}, "Failed", "(5xx) 503"],
    ["a redirect", { class: "redirect", response_status: 302 }, "Failed", "not followed 302"],
    ["a long answer with no status", unanswered("too_large"), "Not confirmed", "too large"],
    ["no answer recorded", unanswered("no_result"), "Not confirmed", "It may have been received."],
    ["a timeout", unanswered("timeout"), "Not confirmed", "(timeout)"],
    ["a TLS failure", unanswered("tls"), "Not confirmed", "(TLS)"],
    ["a lost connection", unanswered("unreachable"), "Not confirmed", "could not be reached"],
    ["a name that does not resolve", unanswered("dns"), "Failed", "(DNS)"],
    ["a refused connection", unanswered("refused"), "Failed", "Connection refused"],
    ["a blocked address", unanswered("blocked"), "Failed", "this address is not allowed"],
    ["an unusable key", unanswered("key_unusable"), "Failed", "Nothing was sent"],
  ])("says of %s only what is known", async (_name, change, status, words) => {
    stubLog({ pages: [[delivery(1, change)]] });
    await open();
    expect(must("delivery-status").textContent).toContain(status);
    if (words === null) expect(byId("delivery-class")).toBeNull();
    else expect(must("delivery-class").textContent).toContain(words);
  });

  it("says in Arabic that an attempt with no answer is not confirmed", async () => {
    stubLog({ pages: [[delivery(1, unanswered("no_result"))]] });
    await open("ar");
    expect(must("delivery-status").textContent).toContain("غير مؤكدة");
    expect(must("delivery-class").textContent).toContain("ربما وصل الحدث");
  });

  // The words describe an attempt, which Arabic takes as feminine.
  it("says in Arabic that a delivered attempt arrived", async () => {
    stubLog({ pages: [[delivery(1, { status: "delivered", class: "delivered", response_status: 200 })]] });
    await open("ar");
    expect(must("delivery-status").textContent).toContain("وصلت");
  });

  it("names the receiver in Arabic as the rest of the screens do, and keeps one phrase for sending again", async () => {
    stubLog({ send: () => refusal("conflict", 409, { reason: "already_waiting" }) });
    await open("ar");
    await press(must("delivery-redeliver"));
    expect(dialog()?.textContent).toContain("الخادم المستقبِل");
    await press(must("confirm-run"));
    expect(dialog()?.textContent).toContain("إرساله مرة أخرى");
  });

  it("shows when a waiting attempt is tried next, and offers no second send of it", async () => {
    stubLog({ pages: [[delivery(1, waiting)]] });
    await open();
    expect(must("delivery-next").querySelector("time")?.getAttribute("dateTime")).toBe(
      "2026-12-20T10:00:30.000Z",
    );
    expect(byId("delivery-redeliver")).toBeNull();
  });
});

describe("what the log shows left to right", () => {
  // A long left-to-right value in a line of text wraps to the far edge of an Arabic page; in a box its lines start
  // together.
  it("gives the address, the event id and the receiver's answer each a left-to-right box", async () => {
    stubLog({ pages: [[delivery(1, { excerpt: "ok" })]] });
    await open("ar");
    for (const id of ["delivery-address", "delivery-event-id", "delivery-excerpt"]) {
      const box = must(id);
      expect(box.getAttribute("dir")).toBe("ltr");
      expect(box.className).toContain("self-start");
      expect(box.parentElement?.className).toContain("flex-col");
    }
  });

  it("breaks a word of a receiver's answer only when the word alone does not fit", async () => {
    stubLog({ pages: [[delivery(1, { excerpt: "Try again later." })]] });
    await open();
    expect(must("delivery-excerpt").className).toContain("wrap-anywhere");
    expect(must("delivery-excerpt").className).not.toContain("break-all");
  });

  it("shows a receiver's answer as text, never as markup", async () => {
    const excerpt = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    stubLog({ pages: [[delivery(1, { excerpt })]] });
    await open();
    const shown = must("delivery-excerpt");
    expect(shown.textContent).toBe(excerpt);
    expect(shown.getAttribute("dir")).toBe("ltr");
    expect(document.querySelector("img[src=x]")).toBeNull();
    expect(shown.children).toHaveLength(0);
  });
});

describe("sending one event again", () => {
  it("asks first, sends with a key of its own, says queued and reads the log again", async () => {
    const calls = stubLog();
    await open();
    await press(must("delivery-redeliver"));
    expect(dialog()?.textContent).toContain("Your receiver may get the event twice.");
    expect(calls.sent).toEqual([]);
    await press(must("confirm-run"));
    expect(calls.sent[0]?.path).toContain(`/${delivery(1).id}/redeliver`);
    expect(must("delivery-queued").textContent).toBe("Queued. It is sent shortly.");
    expect(calls.reads).toEqual(["0", "0"]);
    await confirmSend();
    expect(calls.sent[1]?.key).toBeTruthy();
    expect(calls.sent[1]?.key).not.toBe(calls.sent[0]?.key);
  });

  it("names the event it would send, for a screen reader", async () => {
    stubLog({ pages: [[delivery(7)]] });
    await open();
    const name = must("delivery-redeliver").textContent;
    expect(name).toContain("A post part was published");
    expect(name).toContain("7");
  });

  it("gives two attempts of one event different names", async () => {
    const first = delivery(1);
    stubLog({ pages: [[delivery(1, { id: delivery(2).id, attempt: 2 }), first]] });
    await open();
    const [second, earlier] = all("delivery-redeliver").map((button) => button.textContent);
    expect(second).toContain("Attempt 2");
    expect(earlier).toContain("Attempt 1");
    const [row] = all("delivery-row");
    expect([row?.dataset.eventId, row?.dataset.attempt]).toEqual([first.event_id, "2"]);
  });

  it("does not say whether a lost request was queued, and repeats it with the same key", async () => {
    const calls = stubLog({
      send: () => {
        throw new TypeError("network down");
      },
    });
    await open();
    await confirmSend();
    expect(dialog()?.textContent).toContain("It may or may not have been queued.");
    expect(byId("delivery-queued")).toBeNull();
    await press(must("confirm-run"));
    expect(calls.sent[1]?.key).toBe(calls.sent[0]?.key);
  });
});

describe("a send that is refused or cannot be made", () => {
  it.each([
    [
      "webhook_wrong_state",
      () => refusal("conflict", 409, { reason: "webhook_wrong_state" }),
      "This endpoint is off",
    ],
    [
      "already_waiting",
      () => refusal("conflict", 409, { reason: "already_waiting" }),
      "already waiting to be sent again",
    ],
    ["not found", () => refusal("not_found", 404), "no longer in the log"],
    ["a limit", () => refusal("too_many_requests", 429), "Too many sends"],
  ])("says why a send was refused: %s", async (_name, send, words) => {
    stubLog({ send });
    await open();
    await confirmSend();
    expect(dialog()?.textContent).toContain(words);
    expect(byId("delivery-queued")).toBeNull();
  });

  it("is not offered while the endpoint is off, and the screen says nothing is sent", async () => {
    stubLog({ target: { status: "disabled_failures" } });
    await open();
    expect(must("delivery-off").textContent).toContain("Nothing is sent while it is off.");
    expect(byId("delivery-row")).not.toBeNull();
    expect(byId("delivery-redeliver")).toBeNull();
  });

  it("is held while the browser is offline", async () => {
    stubLog();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await open();
    await press(must("delivery-redeliver"));
    expect(must("delivery-redeliver").getAttribute("aria-disabled")).toBe("true");
    expect(dialog()).toBeNull();
  });
});

const off = () => refusal("conflict", 409, { reason: "webhook_wrong_state" });
const focused = () => document.activeElement;
const heading = () => document.querySelector("h1");
const openDialog = async () => {
  must("delivery-redeliver").focus();
  await press(must("delivery-redeliver"));
};
const closeByEscape = async () => {
  key(dialog() as HTMLElement, "Escape");
  await settle();
};
const sendThenClose = async () => {
  await press(must("confirm-run"));
  await closeByEscape();
};

describe("where focus is after the send dialog", () => {
  it.each([
    ["Escape closes it", {}, closeByEscape],
    ["the send succeeds", {}, () => press(must("confirm-run"))],
  ])("returns to the button when %s", async (_name, setup, close) => {
    stubLog(setup);
    await open();
    await openDialog();
    await close();
    await vi.waitFor(() => expect(focused()).toBe(must("delivery-redeliver")));
  });

  it.each([
    ["the endpoint was turned off", { send: off, after: { target: { status: "disabled_failures" } } }],
    ["the attempt left the log", { send: () => refusal("not_found", 404), after: { rows: [] } }],
  ])("moves to the heading when %s and the button is gone", async (_name, setup) => {
    stubLog(setup);
    await open();
    await openDialog();
    await sendThenClose();
    expect(byId("delivery-redeliver")).toBeNull();
    await vi.waitFor(() => expect(focused()).toBe(heading()));
  });

  it("moves to the heading when the button goes only after the dialog closed", async () => {
    const calls = stubLog({ send: off, after: { target: { status: "disabled_failures" }, held: true } });
    await open();
    await openDialog();
    await sendThenClose();
    await vi.waitFor(() => expect(focused()).toBe(must("delivery-redeliver")));
    calls.release();
    await settle();
    await vi.waitFor(() => expect(focused()).toBe(heading()));
  });

  it("finds the list, its buttons and more after the heading, each a stop for the keyboard", async () => {
    stubLog({ pages: [[delivery(1), delivery(2)], [delivery(3)]] });
    await open();
    const stops = [...all("delivery-redeliver"), must("delivery-more")];
    for (const stop of stops) {
      expect(stop.tabIndex).toBeGreaterThanOrEqual(0);
      expect(heading()?.compareDocumentPosition(stop)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
    expect(stops).toHaveLength(3);
  });
});

describe("the log as a whole", () => {
  it("reads older attempts on request and keeps them after a send", async () => {
    const calls = stubLog({ pages: [[delivery(1)], [delivery(2)]] });
    await open();
    expect(all("delivery-row")).toHaveLength(1);
    await press(must("delivery-more"));
    expect(all("delivery-row")).toHaveLength(2);
    expect(byId("delivery-more")).toBeNull();
    await confirmSend();
    expect(all("delivery-row")).toHaveLength(2);
    expect(calls.reads).toEqual(["0", "1", "0", "1"]);
  });

  it("links to the page that shows how to verify a signature", async () => {
    stubLog();
    await open();
    expect(must("signature-guide").getAttribute("href")).toBe(
      "https://github.com/shoutory/shoutory/blob/main/docs/developers/webhooks.md",
    );
  });

  it("says that nothing was delivered yet", async () => {
    stubLog({ pages: [[]] });
    await open();
    expect(document.body.textContent).toContain("No deliveries yet");
  });

  it("shows a failed read as an error, not as an empty log", async () => {
    stubLog({ list: () => refusal("service_unavailable", 503) });
    await open();
    expect(document.body.textContent).toContain("Reference req-42");
    expect(document.body.textContent).not.toContain("No deliveries yet");
  });

  it("answers an endpoint that is not there with the not-found page", async () => {
    stubLog({ target: refusal("not_found", 404) });
    await open();
    expect(byId("delivery-row")).toBeNull();
    expect(document.querySelector("h1")?.textContent).toBe("Page not found");
  });

  it("shows a role without the developer permission nothing of the log", async () => {
    const calls = stubLog({ role: "editor" });
    await open();
    expect(byId("delivery-row")).toBeNull();
    expect(calls.reads).toEqual([]);
  });
});
