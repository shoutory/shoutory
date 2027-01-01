import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  refusal,
  reveal,
  roleOf,
  settle,
} from "../../../test/support/app";
import { byId, type Call, callsOf, stubComposerApi, typeInto } from "../../../test/support/composer-api";

// The UTM presets screen (M-05) and the link shortener settings (T-07): loading, empty first use, failed, a member
// without the permission, saving, the key that is never shown again, and a test that fails. The states are named by
// their test ids and roles; no catalog string is asserted.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const preset = (change: Record<string, unknown> = {}) => ({
  id: "preset-1",
  name: "Newsletter",
  source: "newsletter",
  medium: "email",
  campaign: "launch",
  content: null,
  term: null,
  ...change,
});
const CONFIGURED = {
  configured: true,
  endpoint: "https://sho.example.test/v1/shorten",
  url_field: "long_url",
  auth_header: "authorization",
  response_path: "link",
  generation: 1,
};

interface Setup {
  presets?: () => Response | Promise<Response>;
  shortener?: () => Response | Promise<Response>;
  role?: string;
  answer?: (call: Call) => Response | undefined;
}
async function open(path: string, setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    ...(setup.role === undefined ? {} : { workspaces: roleOf(setup.role) }),
    answer: (call) => {
      if (call.method === "GET" && call.path === "utm-presets")
        return (setup.presets ?? (() => json({ data: { items: [preset()] } })))();
      if (call.method === "GET" && call.path === "link-shortener")
        return (setup.shortener ?? (() => json({ data: CONFIGURED })))();
      return setup.answer?.(call);
    },
  });
  await openApp(path, locale);
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(await reveal(id));
  await settle();
};
const rows = () => document.querySelectorAll('[data-testid="preset-row"]');

describe("the states of the UTM presets screen", () => {
  it("offers the first preset to a member who may edit", async () => {
    await open("/w/w1/utm-presets", { presets: () => json({ data: { items: [] } }) });
    expect(rows()).toHaveLength(0);
    expect(byId("preset-new-empty")).not.toBeNull();
  });

  it("shows a viewer the presets and offers no change", async () => {
    await open("/w/w1/utm-presets", { role: "viewer" });
    expect(rows()).toHaveLength(1);
    expect([byId("preset-new"), byId("preset-edit"), byId("preset-delete")]).toEqual([null, null, null]);
  });

  it("answers a failed read with an alert and no list, and a refused read with the access page", async () => {
    await open("/w/w1/utm-presets", { presets: () => refusal("service_unavailable", 503) });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(byId("presets-page")).toBeNull();
    closeApp();
    await open("/w/w1/utm-presets", { presets: () => refusal("forbidden", 403) });
    expect(byId("forbidden")).not.toBeNull();
  });

  it("isolates a mixed-direction name in its own run in Arabic", async () => {
    await open(
      "/w/w1/utm-presets",
      { presets: () => json({ data: { items: [preset({ name: "Promo عرض" })] } }) },
      "ar",
    );
    expect(rows()[0]?.querySelector("bdi")).not.toBeNull();
  });
});

describe("saving and deleting a preset", () => {
  it("sends the trimmed fields, lists the new preset and keeps the empty optional ones null", async () => {
    let sent: unknown;
    await open("/w/w1/utm-presets", {
      presets: () => json({ data: { items: [] } }),
      answer: (call) => {
        if (call.method !== "POST" || call.path !== "utm-presets") return undefined;
        sent = call.body;
        return json({ data: preset({ id: "preset-2", name: "Spring" }) }, 201);
      },
    });
    await press("preset-new-empty");
    expect(byId("preset-save")?.getAttribute("aria-disabled")).toBe("true");
    typeInto(byId("preset-name") as HTMLInputElement, " Spring ");
    typeInto(byId("preset-source") as HTMLInputElement, "newsletter");
    typeInto(byId("preset-medium") as HTMLInputElement, "email");
    typeInto(byId("preset-campaign") as HTMLInputElement, "spring");
    await press("preset-save");
    expect(sent).toEqual({
      name: "Spring",
      source: "newsletter",
      medium: "email",
      campaign: "spring",
      content: null,
      term: null,
    });
    expect(rows()).toHaveLength(1);
  });

  it("keeps the list in the server's order after a save", async () => {
    await open("/w/w1/utm-presets", {
      presets: () =>
        json({ data: { items: [preset({ id: "p-b", name: "Beta" }), preset({ id: "p-z", name: "zeta" })] } }),
      answer: (call) =>
        call.method === "POST" ? json({ data: preset({ id: "p-a", name: "alpha" }) }, 201) : undefined,
    });
    await press("preset-new");
    typeInto(byId("preset-name") as HTMLInputElement, "alpha");
    typeInto(byId("preset-source") as HTMLInputElement, "s");
    typeInto(byId("preset-medium") as HTMLInputElement, "m");
    typeInto(byId("preset-campaign") as HTMLInputElement, "c");
    await press("preset-save");
    expect([...rows()].map((row) => row.textContent?.slice(0, 4))).toEqual(["alph", "Beta", "zeta"]);
  });
});

describe("a failed save and a delete of a preset", () => {
  it("says the preset limit has been reached with its own message", async () => {
    await open("/w/w1/utm-presets", {
      answer: (call) =>
        call.method === "POST" ? refusal("limit_reached", 409, { reason: "preset_cap" }) : undefined,
    });
    await press("preset-new");
    typeInto(byId("preset-name") as HTMLInputElement, "More");
    typeInto(byId("preset-source") as HTMLInputElement, "s");
    typeInto(byId("preset-medium") as HTMLInputElement, "m");
    typeInto(byId("preset-campaign") as HTMLInputElement, "c");
    await press("preset-save");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("100");
  });

  it("sends one key with a create, the same one again after a lost answer and a new one once it is changed", async () => {
    const stub = await open("/w/w1/utm-presets", {
      answer: (call) => (call.method === "POST" ? refusal("internal_error", 500) : undefined),
    });
    await press("preset-new");
    for (const id of ["name", "source", "medium", "campaign"])
      typeInto(byId(`preset-${id}`) as HTMLInputElement, id);
    await press("preset-save");
    await press("preset-save");
    typeInto(byId("preset-name") as HTMLInputElement, "Another");
    await press("preset-save");
    const [first, again, changed] = callsOf(stub, "POST", "/utm-presets").map(
      (call) => call.headers["Idempotency-Key"],
    );
    expect(first).toBeTruthy();
    expect(again).toBe(first);
    expect(changed).not.toBe(first);
  });

  it("says a taken name is taken and keeps the form open", async () => {
    await open("/w/w1/utm-presets", {
      answer: (call) =>
        call.method === "PATCH" ? refusal("conflict", 409, { reason: "utm_preset_exists" }) : undefined,
    });
    await press("preset-edit");
    typeInto(byId("preset-name") as HTMLInputElement, "Other");
    await press("preset-save");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "A preset with this name already exists. Use another name.",
    );
    expect(byId("preset-form")).not.toBeNull();
  });

  it("asks before deleting, says the posts keep their links, and removes the row", async () => {
    const stub = await open("/w/w1/utm-presets", {
      answer: (call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined),
    });
    await press("preset-delete");
    expect(byId("impact")).not.toBeNull();
    await press("preset-delete-confirm");
    expect(callsOf(stub, "DELETE", "/utm-presets/preset-1")).toHaveLength(1);
    expect(rows()).toHaveLength(0);
  });
});

describe("the states of the link shortener settings", () => {
  it("shows the saved settings with no key and offers the test and the removal", async () => {
    await open("/w/w1/settings/link-shortener");
    expect((byId("shortener-endpoint") as HTMLInputElement).value).toBe(CONFIGURED.endpoint);
    expect((byId("shortener-key") as HTMLInputElement).value).toBe("");
    expect(byId("shortener-key")?.getAttribute("autocomplete")).toBe("new-password");
    expect([byId("shortener-test"), byId("shortener-delete")].map(Boolean)).toEqual([true, true]);
  });

  it("names the header of the key method in its own direction run in Arabic", async () => {
    await open("/w/w1/settings/link-shortener", {}, "ar");
    const shown = byId("shortener-auth")?.textContent ?? "";
    expect(shown).toContain("⁨Authorization: Bearer⁩");
    expect(shown).not.toContain("ترويسة");
  });

  it("offers an empty form and no test before a shortener is saved", async () => {
    await open("/w/w1/settings/link-shortener", { shortener: () => json({ data: { configured: false } }) });
    expect((byId("shortener-endpoint") as HTMLInputElement).value).toBe("");
    expect([byId("shortener-test"), byId("shortener-delete")]).toEqual([null, null]);
    expect(byId("shortener-save")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("answers a failed read with an alert, and a member without the permission with the access page", async () => {
    await open("/w/w1/settings/link-shortener", { shortener: () => refusal("service_unavailable", 503) });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    closeApp();
    await open("/w/w1/settings/link-shortener", { shortener: () => refusal("forbidden", 403) });
    expect(byId("forbidden")).not.toBeNull();
  });

  it("sends the key once with the settings, then shows none of it and says it is saved", async () => {
    let sent: unknown;
    await open("/w/w1/settings/link-shortener", {
      shortener: () => json({ data: { configured: false } }),
      answer: (call) => {
        if (call.method !== "PUT") return undefined;
        sent = call.body;
        return json({ data: { ...CONFIGURED, generation: 1 } });
      },
    });
    typeInto(byId("shortener-endpoint") as HTMLInputElement, CONFIGURED.endpoint);
    typeInto(byId("shortener-key") as HTMLInputElement, "shortener-key-test-1");
    await press("shortener-save");
    expect(sent).toEqual({
      endpoint: CONFIGURED.endpoint,
      key: "shortener-key-test-1",
      url_field: "long_url",
      auth_header: "authorization",
      response_path: "link",
    });
    expect(byId("shortener-saved")).not.toBeNull();
    expect((byId("shortener-key") as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain("shortener-key-test-1");
  });
});

describe("saving the key after a password check", () => {
  it("the key save retries after the step-up dialog and says saved only after the retry", async () => {
    const sent: unknown[] = [];
    await open("/w/w1/settings/link-shortener", {
      shortener: () => json({ data: { configured: false } }),
      answer: (call) => {
        if (call.method !== "PUT") return undefined;
        sent.push(call.body);
        return sent.length === 1 ? refusal("step_up_required", 403) : json({ data: CONFIGURED });
      },
    });
    typeInto(byId("shortener-endpoint") as HTMLInputElement, CONFIGURED.endpoint);
    typeInto(byId("shortener-key") as HTMLInputElement, "shortener-key-test-2");
    await press("shortener-save");
    expect(byId("shortener-saved")).toBeNull();
    await confirmPassword();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(byId("shortener-saved")).not.toBeNull();
  });
});

describe("testing and removing the link shortener", () => {
  it("names what a failed test means and says posts still go out with their long links", async () => {
    await open("/w/w1/settings/link-shortener", {
      answer: (call) =>
        call.method === "POST" && call.path === "link-shortener/test"
          ? json({ data: { verdict: "bad_status" } })
          : undefined,
    });
    await press("shortener-test");
    expect(byId("shortener-test-failed")).not.toBeNull();
    expect(byId("shortener-test-ok")).toBeNull();
  });

  it.each([
    [
      "a key the shortener refused",
      () => json({ data: { verdict: "key_refused" } }),
      "shortener-key-refused",
      "The shortener refused the key",
    ],
    [
      "a saved key that cannot be opened",
      () => refusal("conflict", 409, { reason: "key_unusable" }),
      "shortener-key-unusable",
      "The saved key can no longer be read",
    ],
  ])("gives %s a panel of its own that says to enter a key", async (_name, answer, id, title) => {
    await open("/w/w1/settings/link-shortener", {
      answer: (call) =>
        call.method === "POST" && call.path === "link-shortener/test" ? answer() : undefined,
    });
    await press("shortener-test");
    expect(byId(id)?.textContent).toContain(title);
    expect(byId(id)?.textContent).toContain("Enter");
    expect(document.body.textContent).not.toContain("signing secret");
  });

  it("says too many tests when the throttle answers 429 and shows a passed test as ready", async () => {
    let verdict: Response = refusal("too_many_requests", 429);
    await open("/w/w1/settings/link-shortener", {
      answer: (call) => (call.method === "POST" && call.path === "link-shortener/test" ? verdict : undefined),
    });
    await press("shortener-test");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    verdict = json({ data: { verdict: "ok" } });
    await press("shortener-test");
    expect(byId("shortener-test-ok")).not.toBeNull();
  });

  it("asks before removing the shortener and then offers the empty form", async () => {
    await open("/w/w1/settings/link-shortener", {
      answer: (call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined),
    });
    await press("shortener-delete");
    await press("shortener-delete-confirm");
    expect(byId("shortener-test")).toBeNull();
    expect((byId("shortener-endpoint") as HTMLInputElement).value).toBe("");
  });
});

describe("the link tools show an example in each field", () => {
  const read = (ids: string[]) => ids.map((id) => (byId(id) as HTMLInputElement).placeholder);

  it("gives the shortener an address, a field and an answer path", async () => {
    await open("/w/w1/settings/link-shortener", { shortener: () => json({ data: { configured: false } }) });
    expect(read(["shortener-endpoint", "shortener-url-field", "shortener-response-path"])).toEqual([
      "https://short.example.com/api/shorten",
      "url",
      "data.short_url",
    ]);
  });

  it.each([
    ["en" as const, ["newsletter", "email", "spring_sale", "header_banner", "running shoes"]],
    ["ar" as const, ["newsletter", "email", "spring_sale", "header_banner", "أحذية رياضية"]],
  ])("gives the UTM preset form its five examples in %s", async (locale, expected) => {
    await open("/w/w1/utm-presets", { presets: () => json({ data: { items: [] } }) }, locale);
    await press("preset-new-empty");
    expect(
      read(["preset-source", "preset-medium", "preset-campaign", "preset-content", "preset-term"]),
    ).toEqual(expected);
  });
});
