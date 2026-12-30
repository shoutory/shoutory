import { afterEach, describe, expect, it, vi } from "vitest";
import { aiKey, UNSET_USAGE } from "../../../../test/support/ai-api";
import {
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  pageOf,
  refusal,
  selectTrigger,
  settle,
  stubApi,
  type,
  WORKSPACES,
} from "../../../../test/support/app";

// The "AI usage and limits" section of the workspace's agent settings (UX 3.15a).

const OPENAI = { provider: "openai", server_id: null, source: "workspace", base_url: null };
const READY = { ...UNSET_USAGE, providers: [OPENAI], provider: "openai", model: "model-a" };
const AI = "/api/v1/workspaces/w1/ai/";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
  closeApp();
});

interface Setup {
  usage?: object;
  read?: () => Response | Promise<Response>;
  models?: () => Response;
  write?: (name: string) => Response | Promise<Response> | undefined;
  role?: string;
  permissions?: string[];
  locale?: "en" | "ar";
  /** The keys the workspace holds, as the keys section reads them. */
  keys?: () => object[];
}

const seated = (role: string, permissions?: string[]) =>
  pageOf(
    WORKSPACES.map((workspace) =>
      workspace.id === "w1"
        ? { ...workspace, role, role_name: role, ...(permissions ? { permissions } : {}) }
        : workspace,
    ),
  );

async function open(setup: Setup = {}) {
  let usage: Record<string, unknown> = { ...UNSET_USAGE, ...setup.usage };
  const writes: [string, unknown][] = [];
  let verified = false;
  stubApi({
    ...(setup.role ? { workspaces: seated(setup.role, setup.permissions) } : {}),
    verifyPassword: () => {
      verified = true;
      return json({ status: true });
    },
  });
  const inner = globalThis.fetch;
  const saved = (name: string, body: Record<string, unknown>) => {
    if (name === "limit") usage = { ...usage, ...body };
    if (name === "provider") usage = { ...usage, provider: body.provider, model: body.model };
    if (name === "off" || name === "on") usage = { ...usage, ai_enabled: name === "on" };
    return new Response(null, { status: 204 });
  };
  const listed = () => json({ data: { provider: "openai", verdict: "ok", models: ["model-a", "model-b"] } });
  const reads: Record<string, () => Response | Promise<Response>> = {
    keys: () => json({ data: { keys: setup.keys?.() ?? [], organization_providers: [], servers: [] } }),
    usage: () => setup.read?.() ?? json({ data: usage }),
  };
  const written = (name: string, body: Record<string, unknown>) => {
    writes.push([name, body]);
    if (name === "models") return setup.models?.() ?? listed();
    const own = setup.write?.(name);
    if (own) return own;
    if (name === "on" && !verified) return refusal("step_up_required", 403, { method: "password" });
    return saved(name, body);
  };
  const answer = (path: string, init?: RequestInit) => {
    if (!path.startsWith(AI)) return inner(path, init);
    const name = path.slice(AI.length);
    const read = reads[name];
    if (read && (init?.method ?? "GET") === "GET") return read();
    return written(name, (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>);
  };
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => Promise.resolve(answer(path, init)));
  await openApp("/w/w1/settings/agents", setup.locale ?? "en");
  for (let at = 0; at < 3; at += 1) await settle();
  return { writes };
}

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement;
const plain = (element: HTMLElement | null) => (element?.textContent ?? "").replace(/[\u2066-\u2069]/g, "");
const section = () => plain(byId("ai-usage"));
const press = async (element: HTMLElement) => {
  click(element);
  await settle();
  await settle();
};
const dialog = () =>
  document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]') as HTMLElement;
const limit = () => byId("ai-limit") as HTMLInputElement;
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];

async function pick(label: string, option: string) {
  await press(selectTrigger(byId("ai-usage"), label));
  await press(options().find((one) => plain(one) === option) as HTMLElement);
}

describe("what the section says", () => {
  it("shows today's spend against the limit, as an estimate with the day's zone", async () => {
    await open({ usage: { ...READY, used_credits: 1_230_001, daily_credit_cap: 5_000_000 } });
    expect(section()).toContain("About $1.24 of $5.00 used today");
    expect(section()).toContain("These figures are estimates. OpenAI decides what you pay.");
    expect(section()).toContain("A call that is cut off counts in full.");
    expect(section()).toContain("The day starts at midnight, Africa/Cairo time.");
    expect(section()).toContain("This workspace uses its own key for OpenAI.");
    expect(byId("ai-at-cap")).toBeNull();
    expect(limit().value).toBe("5.00");
  });
});

describe("today's spend by feature", () => {
  it("lists it below the meter, and only the features that spent", async () => {
    const by_feature = { translate: 340_000, rewrite: 900_000 };
    await open({ usage: { ...READY, used_credits: 1_240_000, by_feature } });
    const parts = byId("ai-usage-by-feature");
    expect([...parts.querySelectorAll("dt")].map((one) => one.textContent)).toEqual(["Rewrite", "Translate"]);
    expect(plain(byId("ai-used-rewrite"))).toContain("$0.90");
    expect(plain(byId("ai-used-translate"))).toContain("$0.34");
    expect(parts.textContent).not.toContain("No AI use today.");
    const meter = byId("ai-usage").querySelector("meter") as Element;
    expect(meter.compareDocumentPosition(parts) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it("names both tones, and shows a feature it has no name for by its code", async () => {
    const by_feature = { casual: 20_000, formal: 10_000, later_task: 30_000 };
    await open({ usage: { ...READY, used_credits: 60_000, by_feature } });
    const parts = byId("ai-usage-by-feature");
    expect([...parts.querySelectorAll("dt")].map(plain)).toEqual([
      "More formal",
      "More casual",
      "later_task",
    ]);
    expect(plain(byId("ai-used-later_task"))).toContain("$0.03");
  });

  it("says that nothing was used today", async () => {
    await open({ usage: READY });
    expect(plain(byId("ai-usage-by-feature"))).toContain("No AI use today.");
  });
});

describe("what the section says about the key", () => {
  it("says whose key is in use below the provider and model", async () => {
    await open({ usage: READY });
    const order = byId("ai-choice-save").compareDocumentPosition(byId("ai-choice-status"));
    expect(order & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it("says that the limit is used up", async () => {
    await open({ usage: { ...READY, used_credits: 5_000_000 } });
    expect(plain(byId("ai-at-cap"))).toContain("Today's limit is used up.");
  });

  it("asks for a key first where there is none, and links to the keys", async () => {
    await open();
    expect(plain(byId("ai-choice-status"))).toBe("Add a key first.");
    expect(section()).toContain("Your provider decides what you pay.");
    expect(byId("ai-usage").querySelector('a[href="#ai-keys"]')?.textContent).toBe("AI keys");
    expect(document.getElementById("ai-keys")).not.toBeNull();
    expect(byId("ai-choice-save")).toBeNull();
  });

  it("chooses nothing for the person, not even the only provider", async () => {
    const { writes } = await open({ usage: { providers: [OPENAI] } });
    expect(plain(byId("ai-choice-status"))).toBe("Choose a provider and a model to use AI features.");
    expect(writes).toEqual([]);
    expect(byId("ai-choice-save").getAttribute("aria-disabled")).toBe("true");
  });

  it.each([
    ["a vendor", { ...UNSET_USAGE, provider: "groq", model: "m" }, "No key for Groq is left."],
    [
      "a server",
      {
        provider: "openai_compatible",
        server_id: "s1",
        base_url: "https://ai.example/v1",
        model: "m",
      },
      "No key for https://ai.example/v1 is left.",
    ],
  ])("says that no key is left for the chosen provider: %s", async (_title, usage, words) => {
    await open({ usage: { ...usage, providers: [OPENAI] } });
    expect(plain(byId("ai-choice-status"))).toContain(words);
  });
});

describe("whose key the section names", () => {
  it("names the organization's key", async () => {
    await open({ usage: { ...READY, providers: [{ ...OPENAI, source: "org" }] } });
    expect(plain(byId("ai-choice-status"))).toBe("This workspace uses the organization's key for OpenAI.");
  });

  it("says no word about an organization in a workspace with its own key", async () => {
    await open({ usage: READY });
    expect(plain(byId("ai-choice-status"))).toBe("This workspace uses its own key for OpenAI.");
    expect(section()).not.toMatch(/organi[sz]ation/i);
  });
});

describe("who sees it, and how it arrives", () => {
  it("tells a person without settings.manage who sees it, and reads nothing", async () => {
    let read = 0;
    await open({
      role: "editor",
      permissions: ["developers.manage"],
      read: () => {
        read += 1;
        return json({ data: READY });
      },
    });
    expect(section()).toContain("Only people who manage settings can see AI usage and limits.");
    expect(byId("ai-usage-figures")).toBeNull();
    expect(read).toBe(0);
  });

  it("shows that it is loading", async () => {
    await open({ read: () => new Promise<Response>(() => undefined) });
    expect(byId("ai-usage").querySelector("[aria-busy], [role='status']")).not.toBeNull();
    expect(byId("ai-usage-figures")).toBeNull();
  });

  it("offers Retry after a read that failed", async () => {
    let failing = true;
    await open({ read: () => (failing ? refusal("internal_error", 500) : json({ data: READY })) });
    failing = false;
    const retry = [...byId("ai-usage").querySelectorAll("button")].find((b) => b.textContent === "Retry");
    await press(retry as HTMLElement);
    expect(byId("ai-usage-figures")).not.toBeNull();
  });

  it("speaks Arabic, with the limit read left to right", async () => {
    await open({ usage: READY, locale: "ar" });
    expect(section()).toContain("استخدام الذكاء الاصطناعي وحدوده");
    expect(section()).toContain("الطلب الذي ينقطع يُحتسب كاملًا.");
    expect(limit().dir).toBe("ltr");
  });
});

describe("the provider and the model", () => {
  it("lists the models of the picked provider and saves both", async () => {
    const { writes } = await open({ usage: { providers: [OPENAI] } });
    await pick("Provider for AI features", "OpenAI");
    await pick("Model", "model-b");
    await press(byId("ai-choice-save"));
    expect(writes).toEqual([
      ["models", { provider: "openai" }],
      ["provider", { provider: "openai", model: "model-b" }],
    ]);
    expect(plain(byId("ai-choice-status"))).toBe("This workspace uses its own key for OpenAI.");
    expect(byId("ai-choice-saved").getAttribute("role")).toBe("status");
    expect(plain(byId("ai-choice-saved"))).toBe("Saved");
    await pick("Model", "model-a");
    expect(plain(byId("ai-choice-saved"))).toBe("");
  });
});

const PROVIDER_SILENT = "OpenAI did not send its list of models. Try again.";

describe("a list of models that failed", () => {
  it.each([
    [
      "the provider did not answer",
      () => json({ data: { provider: "openai", verdict: "unreachable", models: [] } }),
      true,
    ],
    ["our server refused it", () => refusal("too_many_requests", 429), false],
  ])("says who is at fault where %s, and tries again on Retry", async (_title, failure, providers) => {
    let answers = 0;
    const listed = () => json({ data: { provider: "openai", verdict: "ok", models: ["model-a"] } });
    const { writes } = await open({ usage: READY, models: () => (answers++ === 0 ? failure() : listed()) });
    const said = plain(byId("ai-models-failed").querySelector('[role="alert"]'));
    expect(said).not.toBe("");
    expect(said === PROVIDER_SILENT).toBe(providers);
    expect(plain(byId("ai-models-failed")).includes(PROVIDER_SILENT)).toBe(providers);
    byId("ai-models-retry").focus();
    await press(byId("ai-models-retry"));
    expect(byId("ai-models-failed")).toBeNull();
    expect(document.activeElement).toBe(byId("ai-model"));
    expect(writes.map(([name]) => name)).toEqual(["models", "models"]);
  });

  it.each([
    ["rejected_key", "OpenAI refused this key. Check that you copied all of it."],
    ["blocked_address", "This address is not allowed."],
    ["redirect", "OpenAI sent us to another address, and we do not follow it. Use the final address."],
    [
      "bad_answer",
      "We could not read the answer from OpenAI. Check that the address is an OpenAI-compatible API.",
    ],
    ["unreachable", PROVIDER_SILENT],
    ["rate_limited", PROVIDER_SILENT],
    ["a_verdict_of_later", PROVIDER_SILENT],
  ])("says what the list of models met with: %s", async (verdict, words) => {
    const models = () => json({ data: { provider: "openai", verdict, models: [] } });
    await open({ usage: READY, models });
    expect(plain(byId("ai-models-failed").querySelector('[role="alert"]'))).toBe(words);
    expect(byId("ai-models-retry")).not.toBeNull();
  });
});

describe("a key changed on the same page", () => {
  const usageOf = (providers: object[]) => () => json({ data: { ...READY, providers } });

  it("is seen by the section when a key is added, keeping what was being typed", async () => {
    let providers: object[] = [];
    await open({
      read: () => json({ data: { ...UNSET_USAGE, providers } }),
      write: (name) => {
        if (name !== "keys") return undefined;
        providers = [OPENAI];
        return json({ data: { id: "key-new" } }, 201);
      },
    });
    expect(plain(byId("ai-choice-status"))).toBe("Add a key first.");
    type(limit(), "7");
    await press(byId("ai-key-add"));
    type(byId("ai-key-label") as HTMLInputElement, "Main");
    type(byId("ai-key-secret") as HTMLInputElement, "ai-key-0011");
    await press(byId("ai-key-save"));
    expect(plain(byId("ai-choice-status"))).toBe("Choose a provider and a model to use AI features.");
    expect(limit().value).toBe("7");
  });

  it("is seen by the section when the chosen provider's key is revoked", async () => {
    let providers: object[] = [OPENAI];
    await open({
      keys: () => (providers.length > 0 ? [aiKey()] : []),
      read: () => usageOf(providers)(),
      write: (name) => {
        if (name !== "keys/key-1") return undefined;
        providers = [];
        return new Response(null, { status: 204 });
      },
    });
    await press(byId("ai-key-revoke"));
    await press(byId("confirm-run"));
    expect(plain(byId("ai-choice-status"))).toBe(
      "No key for OpenAI is left. Add one or choose another provider.",
    );
  });

  it("asks again for a list of models that failed, once a key was tested", async () => {
    let answers = 0;
    const listed = () => json({ data: { provider: "openai", verdict: "ok", models: ["model-a"] } });
    await open({
      usage: READY,
      keys: () => [aiKey()],
      models: () => (answers++ === 0 ? refusal("too_many_requests", 429) : listed()),
      write: (name) => (name === "keys/test" ? json({ data: { verdict: "ok" } }) : undefined),
    });
    expect(byId("ai-models-failed")).not.toBeNull();
    await press(byId("ai-key-test"));
    expect(byId("ai-models-failed")).toBeNull();
    expect(answers).toBe(2);
  });
});

describe("the daily limit", () => {
  it("is saved in credits from the dollars typed", async () => {
    const { writes } = await open({ usage: READY });
    type(limit(), "١٢٫٣");
    await press(byId("ai-limit-save"));
    expect(writes.at(-1)).toEqual(["limit", { daily_credit_cap: 12_300_000 }]);
    expect(section()).toContain("of $12.30 used today");
    expect(byId("ai-limit-saved").getAttribute("role")).toBe("status");
    expect(plain(byId("ai-limit-saved"))).toBe("Saved");
    type(limit(), "12.4");
    await settle();
    expect(plain(byId("ai-limit-saved"))).toBe("");
  });

  it.each([
    ["$8", 8_000_000],
    ["$ 1,234.5", 1_234_500_000],
    ["10,000", 10_000_000_000],
    ["١٠٬٠٠٠", 10_000_000_000],
  ])("takes the dollar sign and thousands marks of %j", async (typed, credits) => {
    const { writes } = await open({ usage: READY });
    type(limit(), typed);
    await press(byId("ai-limit-save"));
    expect(writes.at(-1)).toEqual(["limit", { daily_credit_cap: credits }]);
  });

  it.each(["0.99", "10000.01", "5.001", "-5", "", "1e3", "1,5", "1,00", "0,500", "10,0000", "5$", "$"])(
    "is not sent for %j, and the field takes the focus",
    async (typed) => {
      const { writes } = await open({ usage: READY });
      type(limit(), typed);
      byId("ai-limit-save").focus();
      await press(byId("ai-limit-save"));
      expect(section()).toContain("Enter an amount from $1 to $10,000.");
      expect(document.activeElement).toBe(limit());
      expect(writes.filter(([name]) => name === "limit")).toEqual([]);
    },
  );

  it("claims nothing when the answer is lost, and keeps what was typed", async () => {
    await open({ usage: READY, write: () => Promise.reject(new TypeError("lost")) });
    type(limit(), "8");
    await press(byId("ai-limit-save"));
    expect(section()).toContain("We could not confirm whether this was done");
    expect(limit().value).toBe("8");
    expect(section()).toContain("of $5.00 used today");
    expect(plain(byId("ai-limit-saved"))).toBe("");
  });
});

describe("a write and the read after it both fail", () => {
  const save = async () => press(byId("ai-limit-save"));
  const choose = async () => {
    await pick("Model", "model-b");
    await press(byId("ai-choice-save"));
  };
  const turnOff = async () => {
    await press(byId("ai-turn-off"));
    await press(byId("confirm-run"));
  };
  const turnOn = async () => press(byId("ai-turn-on"));

  it.each([
    ["the limit", true, save],
    ["the provider and model", true, choose],
    ["turning AI off", true, turnOff],
    ["turning AI on", false, turnOn],
  ])("leave the screen as it was: %s", async (_title, enabled, act) => {
    let written = false;
    await open({
      read: () =>
        written ? Promise.reject(new TypeError("lost")) : json({ data: { ...READY, ai_enabled: enabled } }),
      write: () => {
        written = true;
        return Promise.reject(new TypeError("lost"));
      },
    });
    type(limit(), "8");
    await act();
    expect(written).toBe(true);
    expect(plain(document.body)).toContain("We could not confirm whether this was done");
    if (dialog()) await press(byId("confirm-cancel"));
    expect(byId("ai-usage-figures")).not.toBeNull();
    expect(limit().value).toBe("8");
  });
});

describe("AI off and on", () => {
  it("says what stops before turning it off, and can be left on", async () => {
    const { writes } = await open({ usage: READY });
    await press(byId("ai-turn-off"));
    expect(plain(dialog())).toContain(
      "No new AI request will be sent from this workspace. Keys and usage stay. Only an Owner can turn it on again.",
    );
    expect(plain(byId("confirm-cancel"))).toBe("Keep AI on");
    await press(byId("confirm-cancel"));
    expect(writes.filter(([name]) => name === "off")).toEqual([]);
    await press(byId("ai-turn-off"));
    await press(byId("confirm-run"));
    expect(plain(byId("ai-off"))).toBe("AI is off in this workspace.");
    expect(document.activeElement?.textContent).toBe("AI usage and limits");
  });

  it("lets the Owner turn it on after confirming it is them", async () => {
    const { writes } = await open({ usage: { ...READY, ai_enabled: false } });
    await press(byId("ai-turn-on"));
    await confirmPassword();
    await settle();
    expect(writes.filter(([name]) => name === "on")).toHaveLength(2);
    expect(byId("ai-off")).toBeNull();
  });

  it("shows an Admin the control and why it is not theirs", async () => {
    const { writes } = await open({ usage: { ...READY, ai_enabled: false }, role: "admin" });
    expect(section()).toContain("Only an Owner can turn AI on again.");
    await press(byId("ai-turn-on"));
    expect(writes.filter(([name]) => name === "on")).toEqual([]);
  });

  it("sends nothing while the browser is offline, and says so once", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { writes } = await open({ usage: READY });
    await press(byId("ai-turn-off"));
    await press(byId("ai-limit-save"));
    await press(byId("ai-choice-save"));
    expect(section().split("You are offline. Nothing was changed.")).toHaveLength(2);
    expect(byId("ai-models-failed")).toBeNull();
    expect(writes).toEqual([]);
  });
});
