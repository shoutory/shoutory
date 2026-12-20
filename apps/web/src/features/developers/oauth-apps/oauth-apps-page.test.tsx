import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  press,
  refusal,
  roleOf,
  settle,
  stubApi,
  type,
} from "../../../../test/support/app";
import type { OAuthApp } from "./oauth-apps-data";

// The apps screen: a list of blocks with the client ID and the not verified mark, a registration that holds the
// dialog open until the server answers, and a delete that says what ends first and asks for the step-up.
const app = (change: Partial<OAuthApp> = {}): OAuthApp => ({
  client_id: "client-abc",
  name: "Zapier bridge",
  redirect_uris: ["https://app.customer.example.test/cb"],
  application_type: "web",
  created_at: "2026-01-01T00:00:00.000Z",
  connections: 0,
  ...change,
});

interface Setup {
  rows?: () => Response;
  create?: () => Response;
  role?: string;
}
type Call = { method: string; path: string; body: unknown };

function stubApps(setup: Setup = {}) {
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
    vi.fn((path: string, init?: RequestInit) => {
      const { pathname } = new URL(path, "http://same-origin.invalid");
      const method = init?.method ?? "GET";
      if (!pathname.includes("/oauth-apps")) return inner(path, init);
      calls.push({ method, path: pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (method === "GET")
        return Promise.resolve((setup.rows ?? (() => json({ data: [], meta: { next_cursor: null } })))());
      if (method === "POST")
        return Promise.resolve((setup.create ?? (() => json({ data: { client_id: "client-new" } }, 201)))());
      if (!verified) return Promise.resolve(refusal("step_up_required", 403, { method: "password" }));
      return Promise.resolve(json({ data: null }));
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

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement;
const open = (locale: "en" | "ar" = "en") => openApp("/w/w1/settings/oauth-apps", locale);
const rowsOf = (rows: OAuthApp[]) => () => json({ data: rows, meta: { next_cursor: null } });

const typeIntoArea = (field: HTMLElement, text: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  act(() => {
    setter?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

async function fillAndSend(addresses: string) {
  click(byId("oauth-app-new"));
  await settle();
  type(byId("oauth-app-name") as HTMLInputElement, "Billing bridge");
  typeIntoArea(byId("oauth-app-uris"), addresses);
  click(byId("oauth-app-create"));
  await settle();
}

describe("the list of apps", () => {
  it("shows the name, the client ID, the callbacks and that the app is not verified", async () => {
    stubApps({ rows: rowsOf([app(), app({ client_id: "client-two", name: null, connections: 3 })]) });
    const { host } = await open();
    const rows = [...host.querySelectorAll('[data-testid="oauth-app-row"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Zapier bridge");
    expect(rows[0]?.textContent).toContain("https://app.customer.example.test/cb");
    expect(rows[0]?.textContent).toContain("No one has connected it");
    expect(rows[0]?.querySelector('[data-testid="oauth-app-client-id"]')?.textContent).toBe("client-abc");
    expect(rows[0]?.querySelector('[data-testid="oauth-app-unverified"]')?.textContent).toBe("Not verified");
    expect(rows[1]?.textContent).toContain("client-two");
    expect(rows[1]?.textContent).toContain("3 connections");
  });

  it("says there are no apps yet, and tells a role without the permission to ask an owner without reading any", async () => {
    stubApps();
    const { host } = await open();
    expect(host.textContent).toContain("No apps yet");
    closeApp();
    const calls = stubApps({ role: "editor" });
    const denied = await open();
    expect(denied.host.textContent).toContain("You need the permission to manage developer tools");
    expect(calls).toEqual([]);
  });

  it("answers a failed read with a retry, and the retry reads again", async () => {
    let failing = true;
    const calls = stubApps({
      rows: () => (failing ? refusal("server_error", 500) : rowsOf([app()])()),
    });
    const { host } = await open();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    failing = false;
    click(host.querySelector('[role="alert"] button') as HTMLElement);
    await settle();
    expect(host.querySelectorAll('[data-testid="oauth-app-row"]')).toHaveLength(1);
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(2);
  });
});

describe("registering an app", () => {
  it("sends the name, one address per line and the kind, then reads the list again", async () => {
    const calls = stubApps();
    await open();
    await fillAndSend("https://app.customer.example.test/cb\n\n  https://app.customer.example.test/two  \n");
    expect(calls.filter((call) => call.method === "POST")).toEqual([
      {
        method: "POST",
        path: "/api/v1/workspaces/w1/oauth-apps",
        body: {
          name: "Billing bridge",
          redirect_uris: ["https://app.customer.example.test/cb", "https://app.customer.example.test/two"],
          application_type: "web",
        },
      },
    ]);
    expect(dialog()).toBeNull();
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(2);
  });

  it("refuses an empty name or no address before any call", async () => {
    const calls = stubApps();
    await open();
    click(byId("oauth-app-new"));
    await settle();
    click(byId("oauth-app-create"));
    await settle();
    expect(byId("oauth-app-invalid")).not.toBeNull();
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it.each([
    ["limit_reached", 409, "already has 20 apps"],
    ["validation_failed", 400, "must start with https://"],
  ] as const)(
    "answers %s in words and keeps the form open with what was typed",
    async (code, status, words) => {
      stubApps({ create: () => refusal(code, status) });
      await open();
      await fillAndSend("https://app.customer.example.test/cb");
      expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(words);
      expect((byId("oauth-app-name") as HTMLInputElement).value).toBe("Billing bridge");
    },
  );
});

describe("a registration the server has not answered", () => {
  it("cannot be dismissed with Escape, and finishes when the answer comes", async () => {
    let answer: (value: Response) => void = () => undefined;
    const waiting = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const calls = stubApps();
    const inner = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) => (init?.method === "POST" ? waiting : inner(path, init))),
    );
    await open();
    await fillAndSend("https://app.customer.example.test/cb");
    press(dialog() as HTMLElement, "Escape");
    await settle();
    expect(dialog()).not.toBeNull();
    answer(json({ data: { client_id: "client-new" } }, 201));
    await settle();
    expect(dialog()).toBeNull();
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(2);
  });
});

describe("deleting an app", () => {
  it("says what ends, asks for the step-up, deletes once and reads the list again", async () => {
    const calls = stubApps({ rows: rowsOf([app({ connections: 2 })]) });
    await open();
    click(byId("oauth-app-delete-client-abc"));
    await settle();
    expect(dialog()?.textContent).toContain("People who connected this app lose access now");
    expect(dialog()?.textContent).toContain("2 connections end now.");
    await act(async () => byId("confirm-run").click());
    await confirmPassword();
    await settle();
    const deletes = calls.filter((call) => call.method === "DELETE");
    expect(deletes.map((call) => call.path)).toEqual([
      "/api/v1/oauth-apps/client-abc",
      "/api/v1/oauth-apps/client-abc",
    ]);
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(2);
  });
});
