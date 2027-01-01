import { i18n } from "@lingui/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BRANDING,
  byText,
  callsTo,
  click,
  closeApp,
  json,
  ORGS,
  openApp,
  pageOf,
  refusal,
  settle,
  stubApi,
  type,
} from "../../test/support/app";

type CatalogOf = typeof import("../i18n/i18n").catalogOf;
const catalogs = vi.hoisted(() => ({
  read: undefined as undefined | ((locale: "en" | "ar") => Promise<never>),
}));
vi.mock("../i18n/i18n", async (importOriginal) => {
  const real = await importOriginal<typeof import("../i18n/i18n")>();
  const catalogOf: CatalogOf = (locale) => catalogs.read?.(locale) ?? real.catalogOf(locale);
  return { ...real, catalogOf };
});

afterEach(() => {
  catalogs.read = undefined;
  vi.unstubAllGlobals();
  closeApp();
});

const COLOURS = {
  light: { primary: "#0b5fd1", on_primary: "#ffffff" },
  dark: { primary: "#8ab4ff", on_primary: "#101010" },
};
const CHALLENGE = { name: "_shoutory-sender.acme.example.test", value: "shoutory-sender=abc" };
const SENDER = {
  address: "hello@acme.example.test",
  name: "Acme Social",
  verified_at: null,
  challenge: CHALLENGE,
};
const config = (over: object) => () => json({ data: { ...BRANDING, ...over } });

async function openPage(role: string, api = {}, locale: "en" | "ar" = "en", type_ = "agency") {
  const organizations = pageOf(
    ORGS.map((org) => (org.id === "o1" ? { ...org, org_role: role, type: type_ } : org)) as never,
  );
  const stub = stubApi({ organizations, ...api });
  const opened = await openApp("/o/o1/branding", locale);
  await settle();
  return { stub, ...opened };
}
// The preview shows once the catalog of its language has loaded.
const previewOf = (host: HTMLElement) =>
  vi.waitFor(() => {
    const found = host.querySelector<HTMLElement>('[data-testid="branding-preview"]');
    if (found === null) throw new Error("the preview has not shown yet");
    return found;
  });
const input = (host: HTMLElement, name: string) =>
  host.querySelector(`input[name="${name}"]`) as HTMLInputElement;
const saved = (stub: ReturnType<typeof stubApi>) =>
  JSON.parse(String(callsTo(stub, "PUT", "/organizations/o1/branding")[0]?.[1]?.body));

describe("the branding page states", () => {
  it("holds a busy status region while the settings are read", async () => {
    const { host } = await openPage("owner", { orgBranding: () => new Promise<Response>(() => undefined) });
    expect(host.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  });

  it("shows a failed read as an error with a retry, never as an empty form", async () => {
    const { host } = await openPage("owner", { orgBranding: () => refusal("server_error", 500) });
    expect(host.querySelector('main [role="alert"]')).not.toBeNull();
    expect(byText(host, "button", "Retry")).toBeDefined();
    expect(host.querySelector("form")).toBeNull();
  });

  it.each(["member", "billing"])("a %s sees the page unavailable and makes no read", async (role) => {
    const { stub, host } = await openPage(role);
    expect(host.textContent).toMatch(/only an owner or admin of this organization can see this page/i);
    expect(callsTo(stub, "GET", "/organizations/o1/branding")).toHaveLength(0);
  });

  it("is not found for a personal organization, which has no clients to show a brand to", async () => {
    const { host } = await openPage("owner", {}, "en", "personal");
    expect(host.querySelector("form")).toBeNull();
    expect(host.textContent).not.toContain("Save branding");
  });

  it("shows the saved settings in a form whose fields all have names", async () => {
    const { host } = await openPage("admin", {
      orgBranding: config({ product_name: "Acme Social", colours: COLOURS, sender: SENDER }),
    });
    expect(input(host, "product_name").value).toBe("Acme Social");
    expect(input(host, "light_primary").value).toBe("#0b5fd1");
    expect(input(host, "sender_address").value).toBe("hello@acme.example.test");
    for (const field of host.querySelectorAll("input")) {
      expect(field.labels?.length, field.name).toBeGreaterThan(0);
    }
  });
});

describe("saving the branding", () => {
  it("sends the trimmed name, the colours and the sender, and says Saved", async () => {
    const { stub, host } = await openPage("owner");
    type(input(host, "product_name"), "  Acme Social ");
    for (const [field, value] of Object.entries({
      light_primary: "#0b5fd1",
      light_on_primary: "#ffffff",
      dark_primary: "#8ab4ff",
      dark_on_primary: "#101010",
    })) {
      type(input(host, field), value);
    }
    type(input(host, "sender_address"), "hello@acme.example.test");
    click(byText(host, "button", "Save branding"));
    await settle();
    expect(saved(stub)).toEqual({
      product_name: "Acme Social",
      colours: COLOURS,
      logo: null,
      sender: { address: "hello@acme.example.test", name: "Acme Social" },
    });
    expect(host.querySelector('[data-testid="branding-saved"]')?.textContent).toBe("Saved");
  });
});

describe("what a save keeps on screen and refuses", () => {
  it("keeps Saved and the sender check on screen when the read after them answers something new", async () => {
    let stored: object = BRANDING;
    const { host } = await openPage("owner", {
      orgBranding: () => json({ data: stored }),
      orgBrandingSave: () => {
        stored = { ...BRANDING, product_name: "Acme Social", sender: SENDER };
        return json({ data: { saved: true } });
      },
      senderCheck: () => {
        stored = {
          ...BRANDING,
          product_name: "Acme Social",
          sender: { ...SENDER, verified_at: "2026-12-01T10:00:00.000Z" },
        };
        return json({ data: { status: "verified", records: [], challenge: CHALLENGE } });
      },
    });
    type(input(host, "product_name"), "Acme Social");
    type(input(host, "sender_address"), SENDER.address);
    click(byText(host, "button", "Save branding"));
    await settle();
    expect(host.querySelector('[data-testid="branding-saved"]')?.textContent).toBe("Saved");
    click(host.querySelector('[data-testid="branding-check"]') as HTMLElement);
    await settle();
    expect([
      host.querySelector('[data-testid="branding-saved"]')?.textContent,
      host.querySelector('[data-testid="branding-check-result"]')?.textContent,
      input(host, "product_name").value,
    ]).toEqual(["Saved", expect.stringContaining("verified"), "Acme Social"]);
  });

  it("does not send a sender address with no sender name and no product name, and names the sender name", async () => {
    const { stub, host } = await openPage("owner");
    type(input(host, "sender_address"), "hello@acme.example.test");
    click(byText(host, "button", "Save branding"));
    await settle();
    expect(callsTo(stub, "PUT", "/organizations/o1/branding")).toHaveLength(0);
    const field = input(host, "sender_name");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.closest("div")?.textContent).toContain("Enter a sender name");
  });
});

describe("the live messages about colours", () => {
  it("are spoken through one status region that was on the page before any of them", async () => {
    const { host } = await openPage("owner");
    const region = host.querySelector('[data-testid="branding-live"]');
    expect([region?.getAttribute("role"), region?.textContent]).toEqual(["status", ""]);
    type(input(host, "light_primary"), "blue");
    expect(region?.textContent).toContain("six lower-case hex digits");
    for (const [field, value] of Object.entries({
      light_primary: "#0b5fd1",
      light_on_primary: "#a9c5f1",
      dark_primary: "#8ab4ff",
      dark_on_primary: "#101010",
    })) {
      type(input(host, field), value);
    }
    expect(host.querySelector('[data-testid="branding-live"]')).toBe(region);
    expect(region?.textContent).toContain("too faint");
    expect(region?.querySelector('[role="status"]')).toBeNull();
  });
});

describe("the ratio shown for a colour pair that is too faint", () => {
  it("never rounds up to the minimum it is below: 4.496 shows as 4.4", async () => {
    const { host } = await openPage("owner");
    for (const [field, value] of Object.entries({
      light_primary: "#0b5fd1",
      light_on_primary: "#e1e1e1",
      dark_primary: "#8ab4ff",
      dark_on_primary: "#101010",
    })) {
      type(input(host, field), value);
    }
    const live = host.querySelector('[data-testid="branding-live"]')?.textContent ?? "";
    expect(live).toContain("(4.4 / 4.5)");
    expect(live).not.toContain("(4.5 / 4.5)");
  });
});

describe("the colours of a save", () => {
  it("does not send a half-filled set of colours and says what to do", async () => {
    const { stub, host } = await openPage("owner");
    type(input(host, "light_primary"), "#0b5fd1");
    click(byText(host, "button", "Save branding"));
    await settle();
    expect(callsTo(stub, "PUT", "/organizations/o1/branding")).toHaveLength(0);
    expect(host.textContent).toContain("Fill all four colours");
  });

  it("names a colour that is not hex, next to its field", async () => {
    const { host } = await openPage("owner");
    type(input(host, "light_primary"), "blue");
    expect(host.textContent).toContain("six lower-case hex digits");
  });

  it("warns before saving that colours below the minimum will be refused, naming each pair", async () => {
    const { host } = await openPage("owner");
    for (const [field, value] of Object.entries({
      light_primary: "#0b5fd1",
      light_on_primary: "#a9c5f1",
      dark_primary: "#8ab4ff",
      dark_on_primary: "#101010",
    })) {
      type(input(host, field), value);
    }
    expect(host.textContent).toContain("Text on the primary colour in the light theme");
    expect(host.textContent).toContain("too faint");
  });
});

describe("what the server refuses in a save", () => {
  it("names the failing pair the server refused, and says nothing was changed", async () => {
    const { host } = await openPage("owner", {
      orgBrandingSave: () =>
        json(
          {
            error: {
              code: "unprocessable_content",
              message: "hidden",
              requestId: "r",
              details: { reason: "contrast", pairs: ["dark:focus_ring"], ratios: ["1.20"] },
            },
          },
          422,
        ),
    });
    type(input(host, "product_name"), "Acme");
    click(byText(host, "button", "Save branding"));
    await settle();
    expect(host.querySelector('main [role="alert"]')?.textContent).toContain(
      "The focus ring in the dark theme",
    );
    expect(host.textContent).toContain("Choose colours with more contrast");
  });

  it("says what a logo must be when the server refuses the file", async () => {
    const { host } = await openPage("owner", {
      orgBrandingSave: () => refusal("unprocessable_content", 422, { reason: "logo_unsuitable" }),
    });
    click(byText(host, "button", "Save branding"));
    await settle();
    expect(host.querySelector('main [role="alert"]')?.textContent).toContain("PNG or JPEG");
  });
});

describe("the sender", () => {
  it("shows a banner that client mail still uses the default sender, and the record to publish, while it is unverified", async () => {
    const { host } = await openPage("owner", { orgBranding: config({ sender: SENDER }) });
    expect(host.textContent).toContain("Not verified yet");
    expect(host.textContent).toContain("default sender");
    expect(host.querySelector('[data-testid="branding-record"]')?.textContent).toBe(
      "_shoutory-sender.acme.example.test = shoutory-sender=abc",
    );
  });

  it("says verified, with the address, only once the server says so", async () => {
    const { host } = await openPage("owner", {
      orgBranding: config({ sender: { ...SENDER, verified_at: "2026-12-01T10:00:00.000Z" } }),
    });
    expect(host.querySelector('[data-testid="branding-sender-verified"]')?.textContent).toContain(
      "hello@acme.example.test",
    );
    expect(host.textContent).not.toContain("Not verified yet");
  });

  it("checks on demand and names each record with what was found", async () => {
    const { stub, host } = await openPage("owner", {
      orgBranding: config({ sender: SENDER }),
      senderCheck: () =>
        json({
          data: {
            status: "not_verified",
            records: [
              { kind: "ownership", state: "present", name: CHALLENGE.name },
              { kind: "SPF", state: "missing", name: "acme.example.test" },
              { kind: "DKIM", state: "unchecked", name: "s1._domainkey.acme.example.test" },
            ],
            challenge: CHALLENGE,
          },
        }),
    });
    click(host.querySelector('[data-testid="branding-check"]') as HTMLElement);
    await settle();
    expect(callsTo(stub, "POST", "/organizations/o1/branding/sender/check")).toHaveLength(1);
    const result = host.querySelector('[data-testid="branding-check-result"]')?.textContent ?? "";
    expect(result).toContain("Not verified. Something is missing");
    expect(host.querySelector('[data-testid="branding-record-SPF"]')?.textContent).toContain("missing");
    expect(host.querySelector('[data-testid="branding-record-DKIM"]')?.textContent).toContain(
      "could not be checked",
    );
  });

  it("says an unknown answer changed nothing and offers another try", async () => {
    const { host } = await openPage("owner", {
      orgBranding: config({ sender: SENDER }),
      senderCheck: () => json({ data: { status: "unknown", records: [], challenge: CHALLENGE } }),
    });
    click(host.querySelector('[data-testid="branding-check"]') as HTMLElement);
    await settle();
    expect(host.querySelector('[data-testid="branding-check-result"]')?.textContent).toContain(
      "Nothing was changed",
    );
  });

  it("has no sender panel when no sender is saved", async () => {
    const { host } = await openPage("owner");
    expect(host.querySelector('[data-testid="branding-sender-panel"]')).toBeNull();
  });
});

describe("resetting to the default look", () => {
  it("shows the impact first and sends nothing until it is confirmed", async () => {
    const { stub, host } = await openPage("owner", {
      orgBranding: config({ product_name: "Acme", colours: COLOURS }),
    });
    click(host.querySelector('[data-testid="branding-reset"]') as HTMLElement);
    expect(host.querySelector('[data-testid="branding-reset-impact"]')?.textContent).toContain(
      "Mail already sent is not changed",
    );
    expect(callsTo(stub, "PUT", "/organizations/o1/branding")).toHaveLength(0);
    click(host.querySelector('[data-testid="branding-reset-confirm"]') as HTMLElement);
    await settle();
    expect(saved(stub)).toEqual({ product_name: null, colours: null, logo: null, sender: null });
  });

  it("moves focus to the confirmation when it opens", async () => {
    const { host } = await openPage("owner");
    click(host.querySelector('[data-testid="branding-reset"]') as HTMLElement);
    await settle();
    const impact = host.querySelector('[data-testid="branding-reset-impact"]');
    expect(document.activeElement).toBe(impact);
  });
});

describe("the logo field", () => {
  it("cannot choose a file when the organization has no workspace, and says why", async () => {
    const { host } = await openPage("owner", { workspaces: pageOf([]) });
    const choose = host.querySelector<HTMLElement>('[data-testid="branding-logo-choose"]');
    expect(choose?.getAttribute("aria-disabled")).toBe("true");
    const reason = choose?.getAttribute("aria-describedby");
    expect(host.querySelector(`[id="${reason}"]`)?.textContent).toContain("no workspace");
  });

  it("says Logo set for a saved logo, never its id", async () => {
    const { host } = await openPage("owner", {
      orgBranding: config({ logo: { workspace_id: "w1", media_id: "media-id-1234" } }),
    });
    const chosen = host.querySelector('[data-testid="branding-logo-chosen"]');
    expect(chosen?.textContent).toBe("Logo set");
    expect(host.textContent).not.toContain("media-id-1234");
  });
});

describe("the logo in the preview", () => {
  it("sits at the inline start by itself: it has no fixed box and no object-start class", async () => {
    const { host } = await openPage("owner", {
      orgBranding: config({ logo: { workspace_id: "w1", media_id: "media-id-1234" } }),
    });
    const logo = (await previewOf(host)).querySelector("img");
    expect(logo).not.toBeNull();
    const classes = (logo?.getAttribute("class") ?? "").split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["h-10", "w-auto", "max-w-40"]));
    expect(classes).not.toContain("object-start");
    expect(classes).not.toContain("w-40");
  });
});

describe("the preview while its language loads", () => {
  it("holds its room and says it is loading while the catalogue is slow", async () => {
    catalogs.read = () => new Promise<never>(() => undefined);
    const { host } = await openPage("owner");
    const waiting = host.querySelector<HTMLElement>('[data-testid="branding-preview-waiting"]');
    expect([
      waiting?.querySelector('[role="status"][aria-busy="true"]') !== null,
      waiting?.className.includes("min-h-"),
    ]).toEqual([true, true]);
    expect(host.querySelector('[data-testid="branding-preview"]')).toBeNull();
  });

  it("says it could not load and tries again on request", async () => {
    let calls = 0;
    catalogs.read = () => (++calls === 1 ? Promise.reject(new Error("offline")) : undefined) as never;
    const { host } = await openPage("owner");
    const failed = host.querySelector('[data-testid="branding-preview-failed"]');
    expect(failed?.getAttribute("role")).toBe("alert");
    click(byText(failed as HTMLElement, "button", "Try again"));
    await previewOf(host);
    expect(host.querySelector('[data-testid="branding-preview-failed"]')).toBeNull();
  });
});

describe("the preview", () => {
  it("shows the portal and the mail with the draft's name and colours, in English first", async () => {
    const { host } = await openPage("owner", {
      orgBranding: config({ product_name: "Acme Social", colours: COLOURS }),
    });
    const preview = await previewOf(host);
    expect(preview.getAttribute("dir")).toBe("ltr");
    expect(preview?.textContent).toContain("Acme Social");
    expect(preview?.textContent).toContain("Posts are waiting for your review");
    expect(
      preview?.closest<HTMLElement>("div.contents")?.style.getPropertyValue("--color-primary"),
    ).toBeTruthy();
  });

  it("switches to Arabic, right to left, in Arabic words, without changing the page's own language", async () => {
    const { host } = await openPage("owner", { orgBranding: config({ product_name: "Acme Social" }) });
    await previewOf(host);
    click(host.querySelector('[data-testid="branding-preview-ar"]') as HTMLElement);
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="branding-preview"]')?.getAttribute("dir")).toBe("rtl"),
    );
    const preview = await previewOf(host);
    expect(preview.getAttribute("lang")).toBe("ar");
    expect(preview.textContent).toMatch(/[؀-ۿ]/);
    expect(i18n.locale).toBe("en");
  });

  it("follows what is typed", async () => {
    const { host } = await openPage("owner");
    const preview = await previewOf(host);
    type(input(host, "product_name"), "Draft Name");
    expect(preview.textContent).toContain("Draft Name");
  });
});

describe("the page in Arabic", () => {
  it("reads right to left with its own words", async () => {
    const { host } = await openPage("owner", {}, "ar");
    expect(host.querySelector("h1")?.textContent).toMatch(/[؀-ۿ]/);
    expect(host.querySelector("form")?.textContent).toMatch(/[؀-ۿ]/);
  });
});

describe("the fields show an example", () => {
  const NAMES = [
    "light_primary",
    "light_on_primary",
    "dark_primary",
    "dark_on_primary",
    "sender_address",
    "sender_name",
  ];

  it.each([
    ["en" as const, ["#RRGGBB", "#RRGGBB", "#RRGGBB", "#RRGGBB", "hello@agency.com", "Agency name"]],
    ["ar" as const, ["#RRGGBB", "#RRGGBB", "#RRGGBB", "#RRGGBB", "hello@agency.com", "اسم الوكالة"]],
  ])(
    "names a colour, an address and a sender name before anything is typed, in %s",
    async (locale, expected) => {
      const { host } = await openPage("owner", {}, locale);
      expect(NAMES.map((name) => input(host, name).placeholder)).toEqual(expected);
    },
  );
});

describe("the colour picker beside each colour field", () => {
  const swatchOf = (host: HTMLElement, field: string) =>
    host.querySelector<HTMLElement>(`[data-testid="branding-${field}-picker"]`) as HTMLElement;
  const hueSlider = () => document.querySelector<HTMLInputElement>('[data-testid="colour-hue"] input');

  it("writes a picked colour into the hex field as lower-case six digits", async () => {
    const { host } = await openPage("owner");
    type(input(host, "light_primary"), "#0b5fd1");
    click(swatchOf(host, "light_primary"));
    await settle();
    const slider = hueSlider();
    expect(slider).not.toBeNull();
    type(slider as HTMLInputElement, "120");
    await settle();
    expect(input(host, "light_primary").value).toMatch(/^#[0-9a-f]{6}$/);
    expect(input(host, "light_primary").value).not.toBe("#0b5fd1");
  });

  it("shows the typed hex colour on its swatch and leaves the other fields alone", async () => {
    const { host } = await openPage("owner");
    type(input(host, "light_primary"), "#ff0000");
    await settle();
    expect(swatchOf(host, "light_primary").innerHTML).toContain("255, 0, 0");
    expect(input(host, "dark_primary").value).toBe("");
  });

  it("opens the picker on a half-typed hex without changing what was typed", async () => {
    const { host } = await openPage("owner");
    type(input(host, "light_primary"), "#12");
    click(swatchOf(host, "light_primary"));
    await settle();
    expect(hueSlider()).not.toBeNull();
    expect(input(host, "light_primary").value).toBe("#12");
  });
});

describe("the way to the page", () => {
  it("is a link on the members page of an organization, and absent for a personal one", async () => {
    const link = '[data-testid="org-branding-link"]';
    stubApi({ organizations: pageOf(ORGS as never) });
    const open = await openApp("/o/o1/members");
    await settle();
    expect(open.host.querySelector(link)?.getAttribute("href")).toBe("/o/o1/branding");
    closeApp();
    stubApi({
      organizations: pageOf(
        ORGS.map((org) => (org.id === "o1" ? { ...org, type: "personal" } : org)) as never,
      ),
    });
    const personal = await openApp("/o/o1/members");
    await settle();
    expect(personal.host.querySelector(link)).toBeNull();
  });
});
