import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, refusal, reveal, roleOf, settle } from "../../../test/support/app";
import { byId, type Call, callsOf, stubComposerApi, typeInto } from "../../../test/support/composer-api";

// The campaigns screen (P-08): loading, empty first use, failed, a viewer who only reads, offline, archived ones hidden
// unless asked for, and the archive that says what stays as it is first. No catalog string is asserted: the states are
// named by their test ids and roles.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const campaign = (change: Record<string, unknown> = {}) => ({
  id: "campaign-1",
  name: "Launch",
  colour: "teal",
  version: 1,
  post_count: 3,
  archived_at: null,
  ...change,
});

interface Setup {
  campaigns?: (call: Call) => Response | Promise<Response>;
  role?: string;
  answer?: (call: Call) => Response | undefined;
}
async function open(setup: Setup = {}) {
  const stub = stubComposerApi({
    ...(setup.role === undefined ? {} : { workspaces: roleOf(setup.role) }),
    answer: (call) => {
      if (call.method === "GET" && call.path.startsWith("campaigns"))
        return (setup.campaigns ?? (() => json({ data: [campaign()] })))(call);
      return setup.answer?.(call);
    },
  });
  await openApp("/w/w1/campaigns");
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(await reveal(id));
  await settle();
};
const rows = () => document.querySelectorAll('[data-testid="campaign-row"]');

describe("the search of the campaigns", () => {
  it("sends the words with the archived choice, keeps the list busy until the server answers, and says when nothing matches", async () => {
    let answer: (call: Call) => Response | Promise<Response> = () => json({ data: [campaign()] });
    const stub = await open({ campaigns: (call) => answer(call) });
    let release: (response: Response) => void = () => undefined;
    answer = () => new Promise<Response>((resolve) => (release = resolve));
    typeInto(byId("campaigns-search") as HTMLInputElement, "إطلاق");
    await press("campaigns-search-submit");
    expect(byId("campaigns-search-results")?.getAttribute("aria-busy")).toBe("true");
    expect(rows()).toHaveLength(1);
    await act(async () => release(json({ data: [] })));
    await settle();
    expect(byId("campaigns-search-results")?.getAttribute("aria-busy")).toBe("false");
    expect(byId("campaigns-search-empty")).not.toBeNull();
    expect(byId("campaign-new-empty")).toBeNull();
    expect(callsOf(stub, "GET", "campaigns?q=").length).toBe(1);
  });
});

describe("a failed search of the campaigns", () => {
  it.each(["en"] as const)("keeps the search field and the words, and asks again on retry", async () => {
    let failing = false;
    await open({
      campaigns: () => (failing ? refusal("service_unavailable", 503) : json({ data: [campaign()] })),
    });
    failing = true;
    typeInto(byId("campaigns-search") as HTMLInputElement, "launch");
    await press("campaigns-search-submit");
    expect(byId("campaigns-search-results")?.querySelector("[role=alert]")).not.toBeNull();
    failing = false;
    await click(document.querySelector<HTMLElement>("[role=alert] button") as HTMLElement);
    await settle();
    expect((byId("campaigns-search") as HTMLInputElement).value).toBe("launch");
    expect(rows()).toHaveLength(1);
  });
});

describe("the states of the campaigns screen", () => {
  it("offers the first campaign to a member who may change campaigns", async () => {
    await open({ campaigns: () => json({ data: [] }) });
    expect(rows()).toHaveLength(0);
    expect(byId("campaign-new-empty")).not.toBeNull();
  });

  it("shows a viewer the campaigns and offers no change", async () => {
    await open({ role: "viewer" });
    expect(rows()).toHaveLength(1);
    expect([byId("campaign-edit"), byId("campaign-archive"), byId("campaign-new")]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("shows the page that says access is missing when the read is refused as forbidden", async () => {
    await open({ campaigns: () => refusal("forbidden", 403) });
    expect(byId("forbidden")).not.toBeNull();
    expect(byId("campaigns-page")).toBeNull();
  });

  it("answers a failed read with an alert and no list", async () => {
    await open({ campaigns: () => refusal("service_unavailable", 503) });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(byId("campaigns-page")).toBeNull();
  });
});

describe("archived campaigns", () => {
  it("asks for them only when the switch is on, and marks them with no change offered", async () => {
    const asked: string[] = [];
    await open({
      campaigns: (call) => {
        asked.push(call.query.toString());
        return json({
          data:
            call.query.get("archived") === "true"
              ? [campaign(), campaign({ id: "campaign-2", archived_at: "2026-11-01T00:00:00Z" })]
              : [campaign()],
        });
      },
    });
    expect(rows()).toHaveLength(1);
    await click(
      document.querySelector('[data-testid="campaigns-page"] input[type="checkbox"]') as HTMLElement,
    );
    await settle();
    expect(asked).toEqual(["", "archived=true"]);
    expect(rows()).toHaveLength(2);
    const archived = [...rows()].find((row) => row.getAttribute("data-archived") === "true");
    expect(archived?.querySelector('[data-testid="campaign-archive"]')).toBeNull();
    expect(archived?.querySelector('[data-testid="campaign-archived"]')).not.toBeNull();
  });
});

const archiveAnswer = (call: Call) =>
  call.method === "POST" && call.path === "campaigns/campaign-1/archive"
    ? json({ data: campaign({ version: 2, archived_at: "2026-11-30T00:00:00Z" }) })
    : undefined;

describe("the keyboard after a campaign is archived", () => {
  it("stays on the row when its buttons give way to the archived mark", async () => {
    let listed = campaign();
    await open({
      campaigns: () => json({ data: [listed] }),
      answer: (call) => {
        const answered = archiveAnswer(call);
        if (answered) listed = campaign({ version: 2, archived_at: "2026-11-30T00:00:00Z" });
        return answered;
      },
    });
    await click(
      document.querySelector('[data-testid="campaigns-page"] input[type="checkbox"]') as HTMLElement,
    );
    await settle();
    byId("campaign-archive")?.focus();
    await press("campaign-archive");
    await press("campaign-archive-confirm");
    await vi.waitFor(() => {
      expect(byId("campaign-archived")).not.toBeNull();
      expect(rows()[0]?.contains(document.activeElement)).toBe(true);
    });
  });
});

describe("archiving a campaign", () => {
  it("shows what stays first, sends nothing until confirmed, and then drops the row", async () => {
    const stub = await open({ answer: archiveAnswer });
    await press("campaign-archive");
    expect(byId("impact")).not.toBeNull();
    expect(callsOf(stub, "POST", "/archive")).toHaveLength(0);
    await press("campaign-archive-confirm");
    expect(callsOf(stub, "POST", "/archive")).toHaveLength(1);
    expect(callsOf(stub, "POST", "/archive")[0]?.headers["Idempotency-Key"]).toBeTruthy();
    expect(rows()).toHaveLength(0);
  });

  it("names the campaign in the title in its own direction run", async () => {
    await open();
    await press("campaign-archive");
    expect(document.querySelector('[role="alertdialog"] h2 bdi')).not.toBeNull();
  });

  it("keeps the campaign and the dialog when the archive is refused", async () => {
    await open({
      answer: (call) => (call.path.endsWith("/archive") ? refusal("service_unavailable", 503) : undefined),
    });
    await press("campaign-archive");
    await press("campaign-archive-confirm");
    expect(byId("impact")?.querySelector('[role="alert"]')).not.toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it("cannot be confirmed while offline", async () => {
    const stub = await open({ answer: archiveAnswer });
    await press("campaign-archive");
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(byId("campaign-archive-confirm")?.getAttribute("aria-disabled")).toBe("true");
    await click(byId("campaign-archive-confirm") as HTMLElement);
    expect(callsOf(stub, "POST", "/archive")).toHaveLength(0);
  });
});

describe("a campaign changed by someone else meanwhile", () => {
  it("reloads the list and sends the next save at the new version", async () => {
    let reads = 0;
    const sent: unknown[] = [];
    await open({
      campaigns: () =>
        json({ data: [campaign(++reads === 1 ? {} : { name: "Launch (theirs)", version: 2 })] }),
      answer: (call) => {
        if (call.method !== "PUT" || call.path !== "campaigns/campaign-1") return undefined;
        sent.push(call.body);
        return sent.length === 1
          ? refusal("conflict", 409, { reason: "version_changed" })
          : json({ data: campaign({ name: "Mine", version: 3 }) });
      },
    });
    await press("campaign-edit");
    typeInto(byId("named-name") as HTMLInputElement, "Mine");
    await press("named-save");
    await press("named-save");
    expect(sent).toEqual([
      { name: "Mine", colour: "teal", version: 1 },
      { name: "Mine", colour: "teal", version: 2 },
    ]);
  });
});

describe("making and changing a campaign", () => {
  it("sends the name and colour with a key and lists the new campaign", async () => {
    let sent: unknown;
    const stub = await open({
      campaigns: () => json({ data: [] }),
      answer: (call) => {
        if (call.method !== "POST" || call.path !== "campaigns") return undefined;
        sent = call.body;
        return json({ data: campaign({ id: "campaign-9", post_count: 0 }) }, 201);
      },
    });
    await press("campaign-new-empty");
    typeInto(byId("named-name") as HTMLInputElement, "Launch");
    await press("named-save");
    expect(sent).toEqual({ name: "Launch", colour: "blue" });
    expect(callsOf(stub, "POST", "/campaigns")[0]?.headers["Idempotency-Key"]).toBeTruthy();
    expect(rows()).toHaveLength(1);
  });

  it("keeps the editor open with an alert when the name is taken", async () => {
    await open({
      campaigns: () => json({ data: [] }),
      answer: (call) =>
        call.method === "POST" && call.path === "campaigns"
          ? refusal("conflict", 409, { reason: "campaign_exists" })
          : undefined,
    });
    await press("campaign-new-empty");
    typeInto(byId("named-name") as HTMLInputElement, "Launch");
    await press("named-save");
    expect(byId("named-editor")?.querySelector('[role="alert"]')).not.toBeNull();
  });
});
