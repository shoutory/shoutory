import { afterEach, describe, expect, it } from "vitest";
import {
  adminSocialRows,
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPassword,
  openAdmin,
  refusal,
  settle,
  type,
} from "../../test/support/app";

afterEach(closeApp);

const PATH = "/admin/providers";
const SECRET = "client-secret-canary-1";
const offered = (...ids: string[]) => ({ adminSocial: () => json({ data: adminSocialRows(ids) }) });
const put = (id: string) => `/api/v1/admin/social-providers/${id}`;
const input = (host: ParentNode, id: string, field: "id" | "secret") =>
  host.querySelector<HTMLInputElement>(`[data-testid="social-client-${field}-${id}"]`) as HTMLInputElement;
const bodiesOf = (calls: ReturnType<typeof callsTo>) =>
  calls.map(([, init]) => JSON.parse(String(init?.body)));

async function fill(host: ParentNode, id: string) {
  type(input(host, id, "id"), "client-id-1");
  type(input(host, id, "secret"), SECRET);
  await settle();
}

describe("the sign-in credentials on the provider apps screen", () => {
  it("says which providers are set, shows each redirect address, and never a stored value", async () => {
    const { host } = await openAdmin(PATH, offered("google"));
    await settle();
    expect(host.querySelector('[data-testid="social-state-google"]')?.textContent).toMatch(/^Set\./);
    expect(host.querySelector('[data-testid="social-state-github"]')?.textContent).toMatch(/^Not set\./);
    // The address is the server's, not one built from the page's own origin.
    expect(host.textContent).toContain("https://app.example.test/api/auth/callback/github");
    expect(host.textContent).not.toContain(window.location.origin);
    expect(input(host, "google", "id").value).toBe("");
    expect(input(host, "google", "secret").value).toBe("");
    expect(input(host, "google", "secret").type).toBe("password");
  });

  it.each([
    ["en" as const, "From the provider's developer console"],
    ["ar" as const, "من لوحة المطوّرين عند المنصة"],
  ])(
    "%s: the client ID field says where to find it, and the secret field shows nothing",
    async (locale, hint) => {
      const { host } = await openAdmin(PATH, offered("google"), locale);
      await settle();
      expect([input(host, "google", "id").placeholder, input(host, "google", "secret").placeholder]).toEqual([
        hint,
        "",
      ]);
    },
  );

  it("tells the operator which kind of GitHub app to register", async () => {
    const { host } = await openAdmin(PATH, offered());
    await settle();
    expect(host.textContent).toMatch(/OAuth App, not a GitHub App/i);
  });

  it("a save asks for the password once, sends both fields, then empties them and says it is stored sealed", async () => {
    const { host, stub } = await openAdmin(PATH, {
      ...offered(),
      ...needsPassword("setSocial", () => json({ data: { configured: true } })),
    });
    await settle();
    await fill(host, "github");
    click(host.querySelector('[data-testid="social-save-github"]') as HTMLElement);
    await settle();
    await confirmPassword();
    expect(bodiesOf(callsTo(stub, "PUT", put("github")))).toEqual([
      { client_id: "client-id-1", client_secret: SECRET },
      { client_id: "client-id-1", client_secret: SECRET },
    ]);
    expect(callsTo(stub, "POST", "/api/auth/verify-password")).toHaveLength(1);
    expect(input(host, "github", "secret").value).toBe("");
    expect(host.textContent).not.toContain(SECRET);
    expect(host.textContent).toMatch(/stored sealed/i);
  });
});

describe("saving and removing the sign-in credentials", () => {
  it("a refused save shows the refusal and keeps what was typed", async () => {
    const { host } = await openAdmin(PATH, { ...offered(), setSocial: () => refusal("forbidden", 403) });
    await settle();
    await fill(host, "google");
    click(host.querySelector('[data-testid="social-save-google"]') as HTMLElement);
    await settle();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(input(host, "google", "id").value).toBe("client-id-1");
  });

  it("removing credentials names what stays and sends an empty body", async () => {
    const { host, stub } = await openAdmin(PATH, offered("google"));
    await settle();
    click(host.querySelector('[data-testid="social-clear-google"]') as HTMLElement);
    await settle();
    expect(document.body.textContent).toMatch(/keep their account and their other ways to sign in/i);
    click(byText(document.body, '[role="dialog"] button', "Remove credentials"));
    await settle();
    expect(bodiesOf(callsTo(stub, "PUT", put("google")))).toEqual([{}]);
  });

  it("an unset provider has no remove button", async () => {
    const { host } = await openAdmin(PATH, offered());
    await settle();
    expect(host.querySelector('[data-testid="social-clear-google"]')).toBeNull();
  });
});
