import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  refusal,
  roleOf,
  settle,
  stubApi,
  type,
} from "../../../../test/support/app";
import type { Endpoint } from "./webhooks-data";

// The endpoints screen: a secret shown once, one outcome per test, a refusal said in words, a lost answer never
// reported as saved, and changes that carry the version and the key the server asks for.
const row = (change: Partial<Endpoint> = {}): Endpoint => ({
  id: "0190a000-0000-7000-8000-0000000000e1",
  url: "https://hooks.customer.example.test/in",
  event_types: ["operation.published"],
  status: "active",
  consecutive_failures: 0,
  version: 3,
  overlap_until: null,
  last_response: null,
  ...change,
});

const EVENTS = [
  { name: "operation.published", version: 1, group: "operation" },
  { name: "approval.requested", version: 1, group: "approval" },
];

interface Setup {
  rows?: Endpoint[];
  role?: string;
  write?: (method: string, path: string) => Response | Promise<Response>;
}
type Call = { method: string; path: string; body: unknown; headers: Record<string, string> };

const page = (data: unknown[]) => json({ data, meta: { next_cursor: null } });

function stubHooks(setup: Setup = {}) {
  let verified = false;
  const calls: Call[] = [];
  stubApi({
    workspaces: roleOf(setup.role ?? "owner"),
    verifyPassword: () => {
      verified = true;
      return json({ status: true });
    },
  });
  const inner = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const { pathname } = new URL(path, "http://same-origin.invalid");
      const method = init?.method ?? "GET";
      if (pathname.endsWith("/webhook-event-types")) return page(EVENTS);
      if (!pathname.includes("/webhook-endpoints")) return inner(path, init);
      if (method === "GET") return page(setup.rows ?? []);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: pathname, body, headers: init?.headers as Record<string, string> });
      if (pathname.endsWith("/rotate-secret") && !verified)
        return refusal("step_up_required", 403, { method: "password" });
      return (
        setup.write?.(method, pathname) ??
        json({ data: { id: row().id, version: 1, secret: "secret-shown-once" } }, 201)
      );
    }),
  );
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  closeApp();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const must = (id: string) => byId(id) as HTMLElement;
const press = async (id: string) => {
  click(must(id));
  await settle();
};
const open = async (locale: "en" | "ar" = "en") => {
  await openApp("/w/w1/settings/webhooks", locale);
};

async function addEndpoint(address: string) {
  await press("webhook-new");
  type(must("webhook-url") as HTMLInputElement, address);
  await press("webhook-select-all");
  await press("webhook-save");
}

describe("webhook endpoints screen", () => {
  it("adds an endpoint with every current event and shows its secret only until it is closed", async () => {
    const calls = stubHooks();
    await open();
    await addEndpoint("https://hooks.customer.example.test/in");
    expect(calls[0]?.body).toEqual({
      url: "https://hooks.customer.example.test/in",
      event_types: ["operation.published", "approval.requested"],
    });
    expect(calls[0]?.headers["Idempotency-Key"]).toBeTruthy();
    expect(must("webhook-secret").textContent).toBe("secret-shown-once");
    await press("webhook-stored");
    await press("webhook-secret-done");
    expect(document.body.textContent).not.toContain("secret-shown-once");
  });

  it.each(["en", "ar"] as const)("says in %s that a refused address was not saved", async (locale) => {
    stubHooks({ write: () => refusal("validation_failed", 400, { reason: "address_not_allowed" }) });
    await open(locale);
    await addEndpoint("http://hooks.customer.example.test/in");
    expect(document.body.textContent).toContain(
      locale === "en" ? "This address is not allowed" : "هذا العنوان غير مسموح",
    );
    expect(byId("webhook-secret")).toBeNull();
  });

  it("does not claim a lost answer was saved", async () => {
    stubHooks({
      write: () => {
        throw new TypeError("network down");
      },
    });
    await open();
    await addEndpoint("https://hooks.customer.example.test/in");
    expect(document.body.textContent).toContain("It may or may not have been saved");
  });
});

describe("a saved endpoint", () => {
  it("shows the class and the status code of a failed test event", async () => {
    stubHooks({
      rows: [row()],
      write: () => json({ data: { outcome: { class: "server_error", status: 503, excerpt: "down" } } }),
    });
    await open();
    await press("webhook-test");
    const outcome = must("webhook-outcome");
    expect(outcome.dataset.class).toBe("server_error");
    expect(outcome.textContent).toContain("503");
    expect(outcome.textContent).not.toContain("Delivered");
    const answer = [...outcome.querySelectorAll("code")].find((code) => code.textContent === "down");
    expect(answer?.className).toContain("wrap-anywhere");
  });

  it("links each endpoint to its delivery log", async () => {
    stubHooks({ rows: [row()] });
    await open();
    const link = must("webhook-log");
    expect(link.getAttribute("href")).toBe(`/w/w1/settings/webhooks/${row().id}`);
    expect(link.textContent).toContain(row().url);
  });

  it("shows a turned off endpoint and turns it on again against the version it read", async () => {
    const calls = stubHooks({ rows: [row({ status: "disabled_failures", consecutive_failures: 20 })] });
    await open();
    expect(must("webhook-disabled").textContent).toContain("too many failures");
    await press("webhook-reenable");
    expect(calls[0]).toMatchObject({ method: "PATCH", body: { enabled: true } });
    expect(calls[0]?.headers).toMatchObject({ "If-Match": '"3"', "Idempotency-Key": expect.any(String) });
  });
});

describe("what an endpoint that is off or changing says", () => {
  const answered = { class: "server_error", status: 503, at: "2026-12-20T10:00:00.000Z" };
  it.each([
    ["turned off after failures", "disabled_failures", answered, "(5xx) 503"],
    ["turned off by a person", "disabled_by_user", { ...answered, class: "dns", status: null }, "(DNS)"],
    ["still on", "active", answered, null],
    ["turned off with nothing sent yet", "disabled_by_user", null, null],
  ] as const)("shows the last response of an endpoint %s", async (_name, status, last, words) => {
    stubHooks({ rows: [row({ status, last_response: last })] });
    await open();
    const shown = byId("webhook-last-response");
    if (words === null) {
      expect(shown).toBeNull();
      return;
    }
    expect(shown?.textContent).toContain(words);
    expect(shown?.querySelector("time")?.getAttribute("dateTime")).toBe(answered.at);
  });

  it("warns that waiting retries go to a new address", async () => {
    stubHooks({ rows: [row()] });
    await open();
    await press("webhook-edit");
    type(must("webhook-url") as HTMLInputElement, "https://new.customer.example.test/in");
    expect(must("webhook-url-change").textContent).toContain(
      "Retries that are waiting go to the new address.",
    );
  });

  it("warns before a new address that the old secret stops at once, and keeps the address when empty", async () => {
    const calls = stubHooks({ rows: [row()] });
    await open();
    await press("webhook-edit");
    expect(byId("webhook-url-change")).toBeNull();
    type(must("webhook-url") as HTMLInputElement, "https://new.customer.example.test/in");
    expect(must("webhook-url-change").textContent).toContain("no overlap");
    type(must("webhook-url") as HTMLInputElement, "");
    await press("webhook-save");
    expect(calls[0]?.body).toEqual({ event_types: ["operation.published"] });
    expect(calls[0]?.headers["If-Match"]).toBe('"3"');
  });
});

describe("an edit of the events alone", () => {
  const edit = async (write?: Setup["write"]) => {
    stubHooks({ rows: [row()], ...(write ? { write } : {}) });
    await open();
    await press("webhook-edit");
  };

  it("says a repeated save was already saved, and speaks of no secret", async () => {
    await edit(() => refusal("conflict", 409, { reason: "idempotency_key_consumed" }));
    await press("webhook-save");
    expect(document.body.textContent).toContain("This change was already saved");
    expect(document.body.textContent).not.toContain("secret was already shown");
  });

  it("asks for an event and for no address when none is chosen", async () => {
    await edit();
    await press("webhook-event-operation.published");
    await press("webhook-save");
    expect(must("webhook-invalid").textContent).toBe("Choose at least one event.");
  });
});

// A second rotation during an overlap ends the oldest secret at once.
describe("a rotation during an overlap", () => {
  const running = "2099-01-01T00:00:00Z";
  const sentence = "The oldest secret stops working now.";
  const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? "";

  it.each([
    ["during an overlap", running, 1],
    ["with no overlap", null, 0],
  ])("%s, before and after a lost answer, says so %#", async (_name, until, times) => {
    stubHooks({
      rows: [row({ overlap_until: until })],
      write: () => {
        throw new TypeError("network down");
      },
    });
    await open();
    await press("webhook-rotate");
    expect(dialogText().split(sentence)).toHaveLength(times + 1);
    await press("confirm-run");
    await confirmPassword();
    await settle();
    expect(dialogText()).toContain("It may or may not have been saved");
    expect(dialogText().split(sentence)).toHaveLength(times * 2 + 1);
  });

  it("says in Arabic that the oldest secret ends", async () => {
    stubHooks({ rows: [row({ overlap_until: running })] });
    await open("ar");
    await press("webhook-rotate");
    expect(dialogText()).toContain(
      "المفتاح السري الأقدم سيتوقف الآن. أي خادم مستقبِل ما زال يستخدمه سيرفض الأحداث حتى تضع المفتاح السري الجديد عنده.",
    );
  });
});

describe("changes that end something", () => {
  it("asks for the password before it rotates, then shows the new secret", async () => {
    const calls = stubHooks({ rows: [row()] });
    await open();
    await press("webhook-rotate");
    expect(document.body.textContent).toContain("24 hours");
    await press("confirm-run");
    await confirmPassword();
    await settle();
    expect(calls.at(-1)?.headers["Idempotency-Key"]).toBe(calls[0]?.headers["Idempotency-Key"]);
    expect(must("webhook-secret").textContent).toBe("secret-shown-once");
  });

  it("deletes against the version it read, after saying what ends", async () => {
    const calls = stubHooks({ rows: [row()], write: () => json({ data: { id: row().id } }) });
    await open();
    await press("webhook-delete");
    expect(document.body.textContent).toContain("cannot be undone");
    await press("confirm-run");
    expect(calls[0]).toMatchObject({ method: "DELETE" });
    expect(calls[0]?.headers).toMatchObject({ "If-Match": '"3"', "Idempotency-Key": expect.any(String) });
  });

  it("shows a role without the developer permission no endpoints", async () => {
    stubHooks({ rows: [row()], role: "editor" });
    await open();
    expect(byId("webhooks-list")).toBeNull();
    expect(byId("webhook-new")).toBeNull();
  });

  it("holds the actions that need the server while the browser is offline", async () => {
    const calls = stubHooks({ rows: [row()] });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await open();
    await press("webhook-test");
    expect(must("webhook-test").getAttribute("aria-disabled")).toBe("true");
    expect(calls).toEqual([]);
  });
});
