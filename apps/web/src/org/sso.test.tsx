import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPassword,
  ORGS,
  openApp,
  optionTexts,
  pageOf,
  placeholdersOf,
  refusal,
  SSO_CONFIG,
  selectTrigger,
  settle,
  stubApi,
  type,
} from "../../test/support/app";

afterEach(() => {
  vi.unstubAllGlobals();
  closeApp();
});

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;

async function openPanel(role: string, api = {}, locale: "en" | "ar" = "en") {
  const organizations = pageOf(ORGS.map((org) => (org.id === "o1" ? { ...org, org_role: role } : org)));
  const stub = stubApi({ organizations, ...api });
  const opened = await openApp("/o/o1/sso", locale);
  await settle();
  return { stub, ...opened };
}

const VERIFIED = {
  id: "d1",
  domain: "company.example.test",
  verified_at: "2026-12-01T10:00:00.000Z",
  enforced: false,
  people: 3,
};
const WAITING = {
  ...VERIFIED,
  verified_at: null,
  record_name: "_shoutory-challenge.company.example.test",
  record_value: "shoutory-verification=abc",
};
const configWith = (over: object) => () => json({ data: { ...SSO_CONFIG, ...over } });

describe("the company sign-in panel states", () => {
  it("holds a busy status region while the configuration is read", async () => {
    const { host } = await openPanel("owner", { ssoConfig: () => new Promise<Response>(() => undefined) });
    expect(host.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  });

  it("shows a failed read as an error with a retry, never as an empty panel", async () => {
    const { host } = await openPanel("owner", { ssoConfig: () => refusal("server_error", 500) });
    expect(host.querySelector('main [role="alert"]')).not.toBeNull();
    expect(byText(host, "button", "Retry")).toBeDefined();
  });

  it("says no domain has been added yet, with what to do", async () => {
    const { host } = await openPanel("owner");
    expect(host.textContent).toMatch(/no domain yet/i);
  });

  it.each(["member", "billing"])("a %s sees the page unavailable and makes no read", async (role) => {
    const { stub, host } = await openPanel(role);
    expect(host.textContent).toMatch(/only an owner or admin of this organization can see this page/i);
    expect(callsTo(stub, "GET", "/organizations/o1/sso")).toHaveLength(0);
  });

  it("shows an Admin the panel read-only, with no form and no write button", async () => {
    const { host } = await openPanel("admin", {
      ssoConfig: configWith({
        can_manage: false,
        provider: {
          id: "p1",
          issuer: "https://idp.example.test",
          client_id: "c",
          groups_claim: "groups",
          admin_mapping_enabled: false,
        },
      }),
    });
    expect(host.textContent).toMatch(/only owners manage company sign-in/i);
    expect(host.querySelector("form")).toBeNull();
  });

  it("reads in Arabic with its own title, and keeps the address left to right", async () => {
    const { host } = await openPanel("owner", { ssoConfig: configWith({ domains: [VERIFIED] }) }, "ar");
    expect(host.querySelector("h1")?.textContent).toBe("تسجيل دخول الشركة");
    const kept = [...host.querySelectorAll('main [dir="ltr"]')].map((node) => node.textContent);
    expect(kept).toContain("company.example.test");
  });
});

describe("the examples the company sign-in fields show", () => {
  const NAMES = ["issuer", "client_id", "client_secret", "groups_claim", "domain", "idp_group", "hours"];
  it.each([
    [
      "en" as const,
      [
        "https://accounts.google.com",
        "From your identity provider's app registration",
        "From your identity provider's app registration",
        "groups",
        "example.com",
        "Marketing",
        "8",
      ],
    ],
    [
      "ar" as const,
      [
        "https://accounts.google.com",
        "من لوحة Google أو Microsoft عند تسجيل التطبيق",
        "من لوحة Google أو Microsoft عند تسجيل التطبيق",
        "groups",
        "example.com",
        "التسويق",
        "8",
      ],
    ],
  ])(
    "%s: each field that needs one has an example, and the secret's is never a value",
    async (locale, expected) => {
      const { host } = await openPanel("owner", { ssoConfig: configWith({ domains: [VERIFIED] }) }, locale);
      expect(placeholdersOf(host, NAMES)).toEqual(expected);
    },
  );
});

describe("the company sign-in panel writes", () => {
  it("saves the provider with the secret in the request only, and clears the secret afterwards", async () => {
    const { stub, host } = await openPanel("owner");
    type(host.querySelector('input[name="issuer"]') as HTMLInputElement, "https://idp.example.test");
    type(host.querySelector('input[name="client_id"]') as HTMLInputElement, "client-1");
    type(host.querySelector('input[name="client_secret"]') as HTMLInputElement, "secret-value-1");
    click(byText(host, "button", "Save"));
    await settle();
    const [call] = callsTo(stub, "PUT", "/organizations/o1/sso/provider");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      client_secret: "secret-value-1",
      issuer: "https://idp.example.test",
    });
    expect((host.querySelector('input[name="client_secret"]') as HTMLInputElement).value).toBe("");
    expect(host.textContent).not.toContain("secret-value-1");
  });

  it("says an address is not allowed in words the person can act on", async () => {
    const { host } = await openPanel("owner", {
      ssoWrite: () => refusal("unprocessable_content", 422, { reason: "address_not_allowed" }),
    });
    type(host.querySelector('input[name="issuer"]') as HTMLInputElement, "http://idp.example.test");
    type(host.querySelector('input[name="client_id"]') as HTMLInputElement, "client-1");
    type(host.querySelector('input[name="client_secret"]') as HTMLInputElement, "x");
    click(byText(host, "button", "Save"));
    await settle();
    expect(host.textContent).toMatch(/this address is not allowed/i);
  });
});

const OWNERS = [
  { user_id: "u1", name: "Person Sample", break_glass: true },
  { user_id: "u2", name: "Second Owner", break_glass: false },
];

describe("the break-glass Owners", () => {
  it.each([
    ["Second Owner", "u2", true],
    ["Person Sample", "u1", false],
  ])("the button of %s sends that Owner and the opposite of their state", async (name, id, on) => {
    const { stub, host } = await openPanel("owner", { ssoConfig: configWith({ owners: OWNERS }) });
    const row = byText(host, "li", name);
    click(row.querySelector("button") as HTMLButtonElement);
    await settle();
    const [call] = callsTo(stub, "PUT", `/organizations/o1/sso/break-glass/${id}`);
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ on });
  });
});

describe("the company sign-in panel provider help", () => {
  it("tells an Owner using Microsoft Entra ID to add the email and xms_edov optional claims", async () => {
    const { host } = await openPanel("owner");
    const help = host.querySelector('[data-testid="sso-issuer-help"]');
    expect(help?.textContent).toMatch(/Entra ID.*email.*xms_edov/i);
  });
});

describe("the company sign-in panel domains", () => {
  it("says people are not counted until an unverified domain is verified, and counts nobody", async () => {
    const waiting = { ...WAITING, people: null };
    const { host } = await openPanel("owner", { ssoConfig: configWith({ domains: [waiting] }) });
    expect(host.textContent).toMatch(/not counted until the domain is verified/i);
    expect(host.textContent).not.toMatch(/\b0 people|\bnull\b/i);
  });

  it("shows what to publish for a domain that is not verified, and a miss never reads as success", async () => {
    const { host } = await openPanel("owner", { ssoConfig: configWith({ domains: [WAITING] }) });
    expect(host.textContent).toContain("_shoutory-challenge.company.example.test");
    expect(host.textContent).toMatch(/not verified/i);
    click(byText(host, "button", "Check now"));
    await settle();
    expect(host.textContent).toMatch(/not found yet/i);
    expect(host.textContent).not.toMatch(/was verified|is verified|now verified/i);
  });

  it("shows the impact before requiring the company sign-in, and sends nothing until it is confirmed", async () => {
    const { stub, host } = await openPanel("owner", { ssoConfig: configWith({ domains: [VERIFIED] }) });
    click(byText(host, "button", "Require company sign-in"));
    await settle();
    expect(withoutIsolates(dialog().textContent)).toMatch(
      /3 people on company\.example\.test can no longer use a password or a link/,
    );
    expect(callsTo(stub, "PUT", "/enforcement")).toHaveLength(0);
    click(byText(document.body, '[role="dialog"] button', "Confirm"));
    await settle();
    expect(callsTo(stub, "PUT", "/organizations/o1/sso/domains/d1/enforcement")).toHaveLength(1);
  });

  it("says a break-glass Owner is needed when the server refuses to require the sign-in", async () => {
    const { host } = await openPanel("owner", {
      ssoConfig: configWith({ domains: [VERIFIED] }),
      ssoWrite: () => refusal("conflict", 409, { reason: "no_break_glass" }),
    });
    click(byText(host, "button", "Require company sign-in"));
    await settle();
    click(byText(document.body, '[role="dialog"] button', "Confirm"));
    await settle();
    expect(dialog().textContent).toMatch(/break-glass owner is needed first/i);
  });

  it("says a provider is needed first when the server refuses for want of one", async () => {
    const { host } = await openPanel("owner", {
      ssoConfig: configWith({ domains: [VERIFIED] }),
      ssoWrite: () => refusal("conflict", 409, { reason: "no_provider" }),
    });
    click(byText(host, "button", "Require company sign-in"));
    await settle();
    click(byText(document.body, '[role="dialog"] button', "Confirm"));
    await settle();
    expect(dialog().textContent).toMatch(/save the provider first/i);
  });
});

describe("the company sign-in panel impact text", () => {
  it.each([
    [1, /1 person on company\.example\.test can no longer use a password or a link/],
    [3, /3 people on company\.example\.test can no longer use a password or a link/],
  ])("states the impact of turning it on for %i people with the right plural", async (people, said) => {
    const { host } = await openPanel("owner", {
      ssoConfig: configWith({ domains: [{ ...VERIFIED, people }] }),
    });
    click(byText(host, "button", "Require company sign-in"));
    await settle();
    expect(withoutIsolates(dialog().textContent)).toMatch(said);
  });

  it("states no count in the confirmation when the server gives none", async () => {
    const { host } = await openPanel("owner", {
      ssoConfig: configWith({ domains: [{ ...VERIFIED, people: null }] }),
    });
    click(byText(host, "button", "Require company sign-in"));
    await settle();
    expect(dialog().textContent).not.toMatch(/\b0 people|\bnull\b|can no longer use a password/i);
  });

  it("states the impact of turning it off", async () => {
    const { host } = await openPanel("owner", {
      ssoConfig: configWith({ domains: [{ ...VERIFIED, enforced: true }] }),
    });
    click(byText(host, "button", "Stop requiring company sign-in"));
    await settle();
    expect(withoutIsolates(dialog().textContent)).toMatch(
      /3 people on company\.example\.test can use a password or a link again/,
    );
  });

  it.each([
    [1, "شخص واحد"],
    [2, "شخصان"],
    [3, "3 أشخاص"],
    [11, "11 شخصاً"],
  ])("states the impact in Arabic for %i people with its own plural form", async (people, said) => {
    const { host } = await openPanel(
      "owner",
      { ssoConfig: configWith({ domains: [{ ...VERIFIED, people }] }) },
      "ar",
    );
    click(host.querySelector('[data-testid="sso-require"]') as HTMLElement);
    await settle();
    expect(withoutIsolates(dialog().textContent)).toContain(said);
  });
});

describe("the company sign-in panel confirmation", () => {
  it("leaves everything as it was when the confirmation is cancelled", async () => {
    const { stub, host } = await openPanel("owner", { ssoConfig: configWith({ domains: [VERIFIED] }) });
    click(byText(host, "button", "Require company sign-in"));
    await settle();
    click(document.querySelector('[data-testid="confirm-cancel"]') as HTMLElement);
    await settle();
    expect([callsTo(stub, "PUT", "/enforcement").length, document.querySelector('[role="dialog"]')]).toEqual([
      0,
      null,
    ]);
    expect(byText(host, "button", "Require company sign-in")).toBeDefined();
  });

  it("names the domain in each repeated button for assistive technology", async () => {
    const other = { ...VERIFIED, id: "d2", domain: "other.example.test" };
    const { host } = await openPanel("owner", { ssoConfig: configWith({ domains: [VERIFIED, other] }) });
    const buttons = [...host.querySelectorAll("button")].filter((b) => b.textContent?.includes("Require"));
    expect(buttons.map((b) => b.querySelector(".sr-only")?.textContent?.trim())).toEqual([
      "company.example.test",
      "other.example.test",
    ]);
  });

  it("adds a domain with the typed name and clears the field", async () => {
    const { stub, host } = await openPanel("owner");
    type(host.querySelector('input[name="domain"]') as HTMLInputElement, "new.example.test");
    click(byText(host, "button", "Add domain"));
    await settle();
    const [call] = callsTo(stub, "POST", "/organizations/o1/sso/domains");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ domain: "new.example.test" });
    expect((host.querySelector('input[name="domain"]') as HTMLInputElement).value).toBe("");
  });
});

const PROVIDER = {
  id: "p1",
  issuer: "https://idp.example.test",
  client_id: "client-1",
  groups_claim: "groups",
  admin_mapping_enabled: false,
};

function withoutIsolates(text: string | null): string {
  return (text ?? "").replaceAll(/[⁦-⁩]/g, "");
}

describe("the company sign-in panel provider and mappings", () => {
  it("shows the saved provider with the secret field empty", async () => {
    const { host } = await openPanel("owner", { ssoConfig: configWith({ provider: PROVIDER }) });
    const [issuer, secret] = ["issuer", "client_secret"].map(
      (name) => (host.querySelector(`input[name="${name}"]`) as HTMLInputElement).value,
    );
    expect([issuer, secret]).toEqual([PROVIDER.issuer, ""]);
    expect(host.querySelector('input[name="client_secret"]')?.getAttribute("autocomplete")).toBe(
      "new-password",
    );
  });

  it.each([
    [false, ["Member", "Billing"]],
    [true, ["Member", "Billing", "Admin"]],
  ])("with the Owner's admin switch %s the role choices are %j", async (admin, roles) => {
    const { host } = await openPanel("owner", {
      ssoConfig: configWith({ provider: { ...PROVIDER, admin_mapping_enabled: admin } }),
    });
    click(selectTrigger(host, "Role"));
    expect(optionTexts()).toEqual(roles);
  });

  it("says there is no mapping yet", async () => {
    const { host } = await openPanel("owner");
    expect(host.textContent).toMatch(/no group mapping yet/i);
  });

  it("removes a mapping by naming its group and no role", async () => {
    const { stub, host } = await openPanel("owner", {
      ssoConfig: configWith({ mappings: [{ idp_group: "staff", role_key: "billing" }] }),
    });
    const remove = byText(host, "li", "staff").querySelector("button") as HTMLElement;
    expect(remove.textContent).toContain("staff");
    click(remove);
    await settle();
    const [call] = callsTo(stub, "PUT", "/organizations/o1/sso/mappings");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ idp_group: "staff", role_key: null });
  });
});

describe("the company sign-in panel lifetime", () => {
  const save = async (text: string, api = {}) => {
    const opened = await openPanel("owner", api);
    type(opened.host.querySelector('input[name="hours"]') as HTMLInputElement, text);
    click(byText(opened.host, "button", "Save lifetime"));
    await settle();
    return opened;
  };

  it.each([
    ["8", 8],
    ["٨", 8],
    ["۲۴", 24],
    [" 12 ", 12],
  ])("sends %j as %i hours", async (text, hours) => {
    const { stub } = await save(text);
    const [call] = callsTo(stub, "PUT", "/organizations/o1/sso/session-lifetime");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ hours });
  });

  it.each(["0", "25", "abc", "", "1.5"])("refuses %j with a message, focus and no request", async (text) => {
    const { stub, host } = await save(text);
    const field = host.querySelector('input[name="hours"]') as HTMLInputElement;
    expect(callsTo(stub, "PUT", "session-lifetime")).toHaveLength(0);
    expect(host.textContent).toMatch(/whole number of hours from 1 to 24/i);
    expect(document.activeElement).toBe(field);
  });
});

describe("the company sign-in panel on a write", () => {
  it("asks for the password when the server wants a fresh proof, then repeats the write once", async () => {
    const { stub, host } = await openPanel(
      "owner",
      needsPassword("ssoWrite", () => json({ data: null })),
    );
    type(host.querySelector('input[name="hours"]') as HTMLInputElement, "8");
    click(byText(host, "button", "Save lifetime"));
    await settle();
    await confirmPassword();
    expect(callsTo(stub, "PUT", "/organizations/o1/sso/session-lifetime")).toHaveLength(2);
  });

  it("announces each saved change in one live region that was there before", async () => {
    const { host } = await openPanel("owner");
    const region = host.querySelector('[data-testid="sso-saved"]') as HTMLElement;
    expect([region.getAttribute("role"), region.textContent]).toEqual(["status", ""]);
    type(host.querySelector('input[name="domain"]') as HTMLInputElement, "new.example.test");
    click(byText(host, "button", "Add domain"));
    await settle();
    expect([host.querySelector('[data-testid="sso-saved"]'), region.textContent]).toEqual([region, "Saved"]);
  });

  it("is offline: a write is not sent and the button says why", async () => {
    const { stub, host } = await openPanel("owner");
    vi.stubGlobal("navigator", { ...navigator, onLine: false });
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });
    type(host.querySelector('input[name="domain"]') as HTMLInputElement, "new.example.test");
    const add = byText(host, "button", "Add domain");
    click(add);
    await settle();
    expect(add.getAttribute("aria-disabled")).toBe("true");
    expect(callsTo(stub, "POST", "/sso/domains")).toHaveLength(0);
    expect(host.textContent).toContain("You are offline. This needs the server.");
  });
});

describe("the company sign-in panel for an Admin", () => {
  it("lists the domains with whether each is verified and required", async () => {
    const { host } = await openPanel("admin", {
      ssoConfig: configWith({
        can_manage: false,
        domains: [
          { ...VERIFIED, enforced: true },
          { ...WAITING, id: "d2", domain: "waiting.example.test" },
        ],
      }),
    });
    const rows = [...host.querySelectorAll('[data-testid="sso-domain-row"]')].map((row) =>
      row.textContent?.replaceAll(/\s+/g, " "),
    );
    expect(rows).toEqual([
      expect.stringMatching(/company\.example\.test Verified Required/),
      expect.stringMatching(/waiting\.example\.test Not verified Not required/),
    ]);
    expect(host.querySelector('[data-testid="sso-domain-row"] button')).toBeNull();
  });
});
