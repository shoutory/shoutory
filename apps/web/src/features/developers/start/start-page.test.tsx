import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, openApp, roleOf, settle, stubApi } from "../../../../test/support/app";

// Where a developer starts: what exists to read, a first request with this workspace's id, and what is being removed.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  closeApp();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const open = async (role = "owner", locale: "en" | "ar" = "en") => {
  stubApi({ workspaces: roleOf(role) });
  await openApp("/w/w1/settings/developers", locale);
};
const links = () =>
  [...document.querySelectorAll('[data-testid="start-links"] a')].map((link) => link.getAttribute("href"));

describe("the developer start page", () => {
  it("fills the first request with this workspace and a placeholder key, and copies it", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await open();
    const code = byId("start-request")?.textContent ?? "";
    expect(code).toContain(`${window.location.origin}/api/v1/workspaces/w1/posts`);
    expect(code).toContain("Bearer shy_YOUR_KEY");
    expect(byId("start-request")?.getAttribute("dir")).toBe("ltr");
    click(byId("start-request-copy") as HTMLElement);
    await settle();
    expect(writeText).toHaveBeenCalledWith(code);
    expect(byId("start-request-state")?.textContent).toBe("Copied");
  });

  it.each([
    "/llms.txt",
    "/docs/developers/openapi.json",
    "/docs/developers/mcp.md",
    "/docs/developers/cli.md",
    "/docs/developers/webhooks.md",
    "https://github.com/shoutory/shoutory/tree/main/packages/cli/skills/shoutory",
    "https://github.com/shoutory/shoutory/tree/main/integrations/claude-plugin",
    "https://github.com/shoutory/shoutory/tree/main/packages/provider-sdk",
    "https://github.com/shoutory/shoutory/tree/main/packages/sdk-node",
    "https://github.com/shoutory/shoutory/tree/main/packages/sdk-python",
    "https://github.com/shoutory/shoutory/tree/main/integrations",
  ])("links %s", async (href) => {
    await open();
    expect(links()).toContain(href);
  });

  it("says the version, links the policy and says that nothing is being removed", async () => {
    vi.stubEnv("SHOUTORY_VERSION", "1.2.3");
    await open();
    const panel = byId("start-deprecation");
    expect(panel?.textContent).toContain("No deprecations announced");
    expect(panel?.querySelector("a")?.getAttribute("href")).toBe("/docs/developers/deprecation.md");
    expect(byId("start-version")?.textContent).toBe("1.2.3");
  });

  it("tells a member without the permission why the page is empty", async () => {
    await open("viewer");
    expect(document.body.textContent).toContain("permission to manage developer tools");
    expect(byId("start-request")).toBeNull();
  });

  it("is worded in Arabic", async () => {
    await open("owner", "ar");
    expect(byId("start-deprecation")?.textContent).toContain("لا إزالات معلنة");
  });
});
