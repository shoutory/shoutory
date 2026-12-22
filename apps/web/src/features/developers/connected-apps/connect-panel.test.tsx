import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, roleOf, settle, stubApi } from "../../../../test/support/app";

// How to connect an AI app, and what the server knows about the ones connected.
const connected = {
  client_id: "a1",
  name: "Terminal",
  publisher_host: null,
  verified: false,
  grants: [
    {
      id: "g1",
      workspace_id: "w1",
      workspace_name: "Acme One",
      user_id: "u1",
      user_name: "Person Sample",
      scopes: ["posts:read"],
      granted_at: "2026-12-01T10:00:00.000Z",
      last_used_at: "2026-12-05T09:00:00.000Z",
    },
  ],
};

function stub(apps: () => unknown[]) {
  stubApi({ workspaces: roleOf("viewer") });
  const inner = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const { pathname } = new URL(path, "http://same-origin.invalid");
      if (!pathname.startsWith("/api/me/connected-apps")) return inner(path, init);
      return json({ data: apps(), meta: { next_cursor: null } });
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeApp();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (element: HTMLElement | null) => {
  click(element as HTMLElement);
  await settle();
};
const tab = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((one) => one.textContent === name);

describe("the panel for connecting an AI app", () => {
  it("shows the panel with no app yet, with this server's address in each client's text", async () => {
    stub(() => []);
    await openApp("/account/connected-apps");
    const address = `${window.location.origin}/mcp`;
    expect(byId("connect-code")?.textContent).toContain(address);
    await press(tab("Cursor") ?? null);
    expect(byId("connect-code")?.textContent).toContain(address);
    expect(byId("connect-panel")?.textContent).toContain("~/.cursor/mcp.json");
    await press(tab("Claude") ?? null);
    expect(byId("connect-panel")?.textContent).toContain("Add custom connector");
    expect(byId("connect-panel")?.textContent).toContain("Organization settings");
  });

  it("shows the server's address by itself, copies it, and names the other apps that take it", async () => {
    const writeText = vi.fn(async () => undefined);
    stub(() => []);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await openApp("/account/connected-apps");
    const address = `${window.location.origin}/mcp`;
    expect(byId("connect-address")?.textContent).toBe(address);
    await press(byId("connect-address-copy"));
    expect(writeText).toHaveBeenCalledWith(address);
    const others = [...(byId("connect-others")?.querySelectorAll("li") ?? [])];
    expect(others.map((one) => one.textContent)).toEqual([
      "Gemini app",
      "Gemini Enterprise",
      "Grok",
      "Grok Build",
      "Microsoft Copilot Studio",
      "Mistral Le Chat",
      "Perplexity",
      "xAI API",
      "Zed",
    ]);
    expect(byId("connect-panel")?.textContent).toContain("API key");
  });
});

describe("checking which apps are connected", () => {
  it("reads the apps again when asked and says which is connected, when it called and what it may do", async () => {
    let apps: unknown[] = [];
    stub(() => apps);
    await openApp("/account/connected-apps");
    await press(byId("connect-check"));
    expect(byId("connect-result")?.textContent).toContain("No app is connected yet");
    apps = [connected];
    await press(byId("connect-check"));
    const result = byId("connect-result")?.textContent ?? "";
    expect(result).toContain("Terminal");
    expect(result).toContain("Acme One");
    expect(result).toContain("December 5, 2026");
    expect(result).toContain("Read posts");
  });

  it("leaves a delete permission that is not in effect out of what an app may do", async () => {
    const [grant] = connected.grants;
    const held = { ...grant, scopes: ["posts:read", "posts:delete"], delete_not_live: true };
    stub(() => [{ ...connected, grants: [held] }]);
    await openApp("/account/connected-apps");
    await press(byId("connect-check"));
    const result = byId("connect-result")?.textContent ?? "";
    expect(result).toContain("Read posts");
    expect(result).not.toContain("Delete");
  });
});
