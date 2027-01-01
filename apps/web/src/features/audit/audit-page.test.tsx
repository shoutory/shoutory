import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONNECT_WS,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  pick,
  refusal,
  settle,
  uuidWorkspaces,
} from "../../../test/support/app";
import { auditPage, auditRow, stubAuditApi } from "../../../test/support/audit-api";

afterEach(closeApp);

const PATH = `/w/${CONNECT_WS}/settings/audit`;
const PANEL = { months: 24, floor_months: 12, effective_months: 24 };

async function visit(api: Parameters<typeof stubAuditApi>[0] = {}, locale: "en" | "ar" = "en") {
  const stub = stubAuditApi({
    workspaces: uuidWorkspaces(),
    log: () => auditPage([]),
    retention: () => json({ data: PANEL }),
    exportList: () => auditPage([]),
    ...api,
  });
  const opened = await openApp(PATH, locale);
  await settle();
  return { stub, ...opened };
}
const state = (host: ParentNode) =>
  host.querySelector<HTMLElement>('[data-testid="audit-log"]')?.dataset.state;
const rows = (host: ParentNode) => [...host.querySelectorAll('[data-testid="audit-row"]')];
const press = (host: ParentNode, id: string) =>
  click(host.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement);
const _field = (host: ParentNode, id: string) =>
  host.querySelector<HTMLInputElement>(`[data-testid="${id}"]`) as HTMLInputElement;

describe("the audit log opened by its address without the permission", () => {
  it("reads as a refusal, not as a load that failed", async () => {
    const refused = () => refusal("forbidden", 403);
    const { host } = await visit({ log: refused, retention: refused, exportList: refused });
    expect(host.textContent).toContain("You do not have access to this page");
    expect(host.textContent).not.toMatch(/could not|try again/i);
  });
});

describe("the workspace audit log (T-08)", () => {
  it("shows who, what, target, when with its time zone and request id, and marks an erased person", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Riyadh");
    const { host } = await visit({
      log: () => auditPage([auditRow(1), auditRow(2, { actor_deleted: true, actor_name: null })]),
    });
    expect(state(host)).toBe("ready");
    expect(rows(host)).toHaveLength(2);
    expect(rows(host)[0]?.textContent).toContain("Person Sample");
    expect(rows(host)[0]?.textContent).toContain("post.created");
    expect(rows(host)[0]?.textContent).toContain("November 27, 2026 at 1:00 PM");
    expect(rows(host)[0]?.textContent).toContain("req-1");
    expect(host.querySelector('[data-testid="audit-actor-deleted"]')?.textContent).toBe("Deleted user");
  });

  it("says entries past the retention are hidden by policy when nothing matches, and has no total", async () => {
    const { host } = await visit();
    expect(state(host)).toBe("empty");
    expect(host.textContent).toContain("Entries older than the retention period are hidden by policy.");
    expect(host.textContent).not.toMatch(/\btotal\b/i);
  });

  it("filters by an action chosen from the closed list, with one request per choice, and clears every filter in one action", async () => {
    const { host, stub } = await visit({ log: () => auditPage([auditRow(1)]) });
    expect(host.querySelector('input[data-testid="audit-filter-action"]')).toBeNull();
    const before = callsTo(stub, "GET", "audit-logs").length;
    pick(host, "Action", "post.scheduled");
    await settle();
    const asked = callsTo(stub, "GET", "audit-logs");
    expect(asked).toHaveLength(before + 1);
    expect(asked.at(-1)?.[0]).toContain("action=post.scheduled");
    await press(host, "audit-filter-clear");
    await settle();
    expect(callsTo(stub, "GET", "audit-logs").at(-1)?.[0]).not.toContain("action=");
    expect(host.querySelector('[data-testid="audit-filter-clear"]')).toBeNull();
  });

  it("loads the next page by cursor and adds it below", async () => {
    const next = auditRow(1).id;
    const { host, stub } = await visit({
      log: (query) => (query.get("cursor") ? auditPage([auditRow(2)]) : auditPage([auditRow(1)], next)),
    });
    await press(host, "audit-more");
    await settle();
    expect(rows(host)).toHaveLength(2);
    expect(callsTo(stub, "GET", "audit-logs").at(-1)?.[0]).toContain(`cursor=${next}`);
    expect(host.querySelector('[data-testid="audit-more"]')).toBeNull();
  });

  it("says why the log could not be read, with a way forward, when the role may not read it", async () => {
    const { host } = await visit({ log: () => refusal("forbidden", 403) });
    expect(host.querySelector('[data-testid="forbidden"]')).not.toBeNull();
    expect(host.querySelector("a")).not.toBeNull();
  });
});

describe("an audit filter that finds nothing", () => {
  it("answers with the filtered-out state and a button that clears the filters", async () => {
    const { host } = await visit();
    expect(host.querySelector('[data-kind="cleared"]')).not.toBeNull();
    pick(host, "Action", "post.scheduled");
    await settle();
    const empty = host.querySelector<HTMLElement>('[data-kind="filtered-out"]');
    expect(empty).not.toBeNull();
    click(empty?.querySelector("button") as HTMLElement);
    await settle();
    expect(host.querySelector('[data-kind="cleared"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="audit-filter-clear"]')).toBeNull();
  });
});

describe("verify, export and retention", () => {
  it("names each day's honest state and the first broken row, never green for an unsigned day", async () => {
    const { host } = await visit({
      verify: () =>
        json({
          data: [
            { day: "2026-11-20", state: "verified" },
            { day: "2026-11-21", state: "unsigned" },
            { day: "2026-11-22", state: "open" },
            { day: "2026-11-23", state: "broken", first_broken_id: "row-9" },
          ],
        }),
    });
    await press(host, "audit-verify-run");
    await settle();
    const days = [...host.querySelectorAll<HTMLElement>('[data-testid="audit-verify-day"]')];
    expect(days.map((day) => day.dataset.state)).toEqual(["verified", "unsigned", "open", "broken"]);
    expect(days[0]?.textContent).toContain("Verified against its signed head");
    expect(days[1]?.textContent).toContain("Unsigned");
    expect(days[3]?.textContent).toContain("row-9");
  });
});

describe("the export panel keeps up with its job", () => {
  const fakeTimers = () =>
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const exportPanel = (host: ParentNode) => host.querySelector('[data-testid="audit-export"]');
  afterEach(() => vi.useRealTimers());

  it("retries a status it could not read, and says the file is still being prepared, never that it failed", async () => {
    fakeTimers();
    let reads = 0;
    const { host } = await visit({
      exportRequest: () => json({ data: { id: "e3", state: "queued" } }, 201),
      exportStatus: () =>
        ++reads === 1 ? refusal("internal", 500) : json({ data: { id: "e3", state: "ready" } }),
    });
    await press(host, "audit-export-run");
    await advance(2_100);
    expect(exportPanel(host)?.textContent).not.toContain("could not be made");
    expect(exportPanel(host)?.querySelector('[data-testid="audit-export-download"]')).toBeNull();
    await advance(2_100);
    expect(reads).toBe(2);
    expect(exportPanel(host)?.querySelector('[data-testid="audit-export-download"]')).not.toBeNull();
  });

  it("stops after repeated failures with a way to check again, and still does not call the export failed", async () => {
    fakeTimers();
    let reads = 0;
    const { host } = await visit({
      exportRequest: () => json({ data: { id: "e4", state: "queued" } }, 201),
      exportStatus: () => {
        reads++;
        return reads <= 5 ? refusal("internal", 500) : json({ data: { id: "e4", state: "ready" } });
      },
    });
    await press(host, "audit-export-run");
    for (let n = 0; n < 5; n++) await advance(10_000);
    expect(reads).toBe(5);
    expect(exportPanel(host)?.textContent).not.toContain("could not be made");
    expect(exportPanel(host)?.textContent).toContain("could not check");
    await press(host, "audit-export-check");
    await advance(10_000);
    expect(exportPanel(host)?.querySelector('[data-testid="audit-export-download"]')).not.toBeNull();
  });
});

describe("the room of the export list", () => {
  const exported = { id: "e9", state: "ready", from: "2026-11-01", to: "2026-11-30" };
  it.each([
    ["still loading", () => new Promise<Response>(() => undefined) as unknown as Response, null],
    ["empty", () => auditPage([]), null],
    ["with an export", () => auditPage([exported]), "0"],
  ])(
    "is a box named apart from the section heading that the keyboard reaches only while it holds rows, %s",
    async (_state, exportList, tabindex) => {
      const { host } = await visit({ exportList });
      const box = host.querySelector<HTMLElement>('[data-testid="audit-export-scroll"]');
      expect([box?.getAttribute("tabindex") ?? null, box?.getAttribute("aria-label")]).toEqual([
        tabindex,
        "Earlier exports",
      ]);
    },
  );

  it.each([
    ["empty", () => auditPage([]), true],
    ["with an export", () => auditPage([exported]), false],
  ])(
    "says there are no exports inside the box only when the list is empty, %s",
    async (_s, exportList, shown) => {
      const { host } = await visit({ exportList });
      const empty = host.querySelector(
        '[data-testid="audit-export-scroll"] [data-testid="audit-export-empty"]',
      );
      expect(empty !== null).toBe(shown);
    },
  );
});

describe("the export list and an expired link", () => {
  it("lists the workspace's exports so a ready file can be found again, and says an old one expired", async () => {
    const { host } = await visit({
      exportList: () =>
        auditPage([
          {
            id: "e9",
            state: "ready",
            from: "2026-11-01",
            to: "2026-11-30",
            expires_at: "2026-12-12T00:00:00Z",
          },
          {
            id: "e8",
            state: "expired",
            from: "2026-10-01",
            to: "2026-10-31",
            expires_at: "2026-11-08T00:00:00Z",
          },
        ]),
    });
    const items = [...host.querySelectorAll<HTMLElement>('[data-testid="audit-export-item"]')];
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("2026-11-01");
    expect(items[0]?.querySelector("a")?.getAttribute("href")).toBe(
      `/api/v1/workspaces/${CONNECT_WS}/audit-exports/e9/download`,
    );
    expect(items[1]?.querySelector("a")).toBeNull();
    expect(items[1]?.textContent).toContain("expired");
  });

  it("says the list could not be read instead of showing none, and adds the next page by cursor", async () => {
    const { host } = await visit({ exportList: () => refusal("internal", 500) });
    expect(host.querySelector('[data-testid="audit-export-list-error"]')?.textContent).toContain(
      "could not list",
    );
    expect(host.querySelector('[data-testid="audit-export-list"]')).toBeNull();
    closeApp();
    const item = (id: string) => ({ id, state: "ready", from: "2026-11-01", to: "2026-11-02" });
    const paged = await visit({
      exportList: (query) => (query.get("cursor") ? auditPage([item("e1")]) : auditPage([item("e2")], "e2")),
    });
    await press(paged.host, "audit-export-more");
    await settle();
    expect(paged.host.querySelectorAll('[data-testid="audit-export-item"]')).toHaveLength(2);
    expect(callsTo(paged.stub, "GET", "audit-exports").at(-1)?.[0]).toContain("cursor=e2");
    expect(paged.host.querySelector('[data-testid="audit-export-more"]')).toBeNull();
  });

  it("answers an expired download link with a notice on the page", async () => {
    stubAuditApi({ workspaces: uuidWorkspaces(), log: () => auditPage([]) });
    const { host } = await openApp(`${PATH}?export=expired`);
    await settle();
    expect(host.querySelector('[data-testid="audit-export-expired-link"]')?.textContent).toContain(
      "The file you opened has expired",
    );
  });
});

describe("what each verify state says", () => {
  const STATES = [
    ["rows_missing", "no entries"],
    ["head_missing", "head of this day is missing"],
    ["signature_invalid", "signature does not match"],
    ["signature_missing", "no signature"],
    ["key_unknown", "key that signed this day"],
    ["object_missing", "copy kept outside the database is missing"],
    ["object_mismatch", "copy kept outside the database differs"],
    ["a_state_added_later", "cannot be checked"],
  ] as const;

  it("gives each failing state its own message with a way forward, and a missing copy is not a mismatch", async () => {
    const { host } = await visit({
      verify: () => json({ data: STATES.map(([state], n) => ({ day: `2026-11-${String(10 + n)}`, state })) }),
    });
    await press(host, "audit-verify-run");
    await settle();
    const days = [...host.querySelectorAll<HTMLElement>('[data-testid="audit-verify-day"]')];
    const texts = days.map((day) => day.textContent ?? "");
    STATES.forEach(([, words], n) => {
      expect(texts[n]?.toLowerCase()).toContain(words);
      expect(texts[n]).toMatch(/ask your instance operator|operator/i);
    });
    expect(new Set(texts.map((text) => text.slice(11))).size).toBe(STATES.length);
    expect(texts.join(" ")).not.toContain("object_missing");
  });
});

describe("export and retention", () => {
  it("asks for a step-up, then shows the file ready to download", async () => {
    let verified = false;
    const { host, stub } = await visit({
      verifyPassword: () => {
        verified = true;
        return json({ status: true });
      },
      exportRequest: () =>
        verified ? json({ data: { id: "e1", state: "ready" } }, 201) : refusal("step_up_required", 403),
    });
    await press(host, "audit-export-run");
    await settle();
    await confirmPassword();
    const link = host.querySelector<HTMLAnchorElement>('[data-testid="audit-export-download"]');
    expect(link?.getAttribute("href")).toBe(`/api/v1/workspaces/${CONNECT_WS}/audit-exports/e1/download`);
    expect(callsTo(stub, "POST", "audit-exports")).toHaveLength(2);
  });

  it("says a running export is being prepared, and that a too large one needs a shorter range", async () => {
    const { host } = await visit({ exportRequest: () => json({ data: { id: "e2", state: "queued" } }, 201) });
    await press(host, "audit-export-run");
    await settle();
    expect(host.querySelector('[data-testid="audit-export"] [role="status"]')?.textContent).toBe(
      "Preparing the file",
    );
    closeApp();
    const failed = await visit({ exportRequest: () => refusal("limit_reached", 409) });
    await press(failed.host, "audit-export-run");
    await settle();
    expect(failed.host.querySelector('[data-testid="audit-export"] h2 ~ *')).not.toBeNull();
  });

  it("shows the effect of the retention and the organization floor, and saves with a step-up", async () => {
    let months = 24;
    let verified = false;
    const { host, stub } = await visit({
      retention: () => json({ data: { months, floor_months: 12, effective_months: months } }),
      verifyPassword: () => {
        verified = true;
        return json({ status: true });
      },
      saveRetention: (_query, body) => {
        if (!verified) return refusal("step_up_required", 403);
        months = (body as { months: number }).months;
        return json({ data: { months } });
      },
    });
    expect(host.querySelector('[data-testid="audit-retention"]')?.textContent).toContain("24 months");
    await press(host, "audit-retention-save");
    await settle();
    await confirmPassword();
    expect(callsTo(stub, "PUT", "audit-retention")).toHaveLength(2);
  });
});

describe("a refused run of a panel", () => {
  it.each([
    ["audit-export-run", "conflict", 409, "in_progress", "An export is already being made."],
    ["audit-verify-run", "validation_failed", 422, "range_too_long", "Choose at most 31 days and try again."],
  ] as const)("says at %s what the server's reason means", async (button, code, status, reason, words) => {
    const answer = () => refusal(code, status, { reason });
    const { host } = await visit({ exportRequest: answer, verify: answer });
    await press(host, button);
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(words);
  });
});

describe("the retention panel shows the effect of a choice before it is saved", () => {
  it.each([
    ["en", ["1 year", "2 years", "3 years"]],
    ["ar", ["سنة واحدة", "سنتان", "3 سنوات"]],
  ] as const)("counts the years of each choice in %s", async (locale, words) => {
    const { host } = await visit({}, locale);
    const options = [...host.querySelectorAll('[data-testid="audit-retention"] option')];
    // The first option is the empty one of the control itself.
    expect(options.slice(1, 4).map((one) => one.textContent)).toEqual(words);
  });

  it("says what a shorter or longer window hides or keeps, and nothing while the choice is the saved value", async () => {
    const { host } = await visit({
      retention: () => json({ data: { months: 36, floor_months: 12, effective_months: 36 } }),
    });
    const preview = () => host.querySelector('[data-testid="audit-retention-preview"]');
    expect(preview()).toBeNull();
    pick(host, "Keep entries for", "2 years");
    await settle();
    expect(preview()?.textContent).toContain("Entries older than 24 months will be hidden");
    pick(host, "Keep entries for", "5 years");
    await settle();
    expect(preview()?.textContent).toContain("Entries up to 60 months old will be kept");
    pick(host, "Keep entries for", "3 years");
    await settle();
    expect(preview()).toBeNull();
  });
});

describe("the organization audit log (O-09)", () => {
  it("lists the rows of the organization's workspaces and shows the pick-one refusal", async () => {
    stubAuditApi({
      workspaces: uuidWorkspaces(),
      orgLog: () => auditPage([auditRow(1, { workspace_id: CONNECT_WS })]),
    });
    const { host } = await openApp("/o/o1/audit");
    await settle();
    expect(host.querySelector("h1")?.textContent).toBe("Organization audit log");
    expect(rows(host)).toHaveLength(1);
    expect(host.querySelector('[data-testid="audit-verify"]')).toBeNull();
    closeApp();
    stubAuditApi({ workspaces: uuidWorkspaces(), orgLog: () => refusal("limit_reached", 409) });
    const refused = await openApp("/o/o1/audit");
    await settle();
    expect(state(refused.host)).toBe("failed");
  });
});

describe("a person refused in one organization", () => {
  it("is not refused in another one they then open", async () => {
    let reads = 0;
    stubAuditApi({
      workspaces: uuidWorkspaces(),
      orgLog: () => (++reads === 1 ? refusal("forbidden", 403) : auditPage([auditRow(1)])),
    });
    const { host, router } = await openApp("/o/o1/audit");
    await settle();
    expect(rows(host)).toHaveLength(0);
    await act(() => router.navigate("/o/o2/audit"));
    await settle();
    expect(rows(host)).toHaveLength(1);
  });
});

describe("a row's detail (T-08 and O-09)", () => {
  it("opens to the projected metadata, the target and the request, and says when there is nothing more", async () => {
    const { host } = await visit({
      log: () =>
        auditPage([
          auditRow(1, { metadata: { post_id: "p-1", decision: "approve" } }),
          auditRow(2, { metadata: {} }),
        ]),
    });
    const toggles = [...host.querySelectorAll<HTMLElement>('[data-testid="audit-row-toggle"]')];
    expect(toggles).toHaveLength(2);
    expect(host.querySelector('[data-testid="audit-row-detail"]')).toBeNull();
    await click(toggles[0] as HTMLElement);
    const detail = host.querySelector('[data-testid="audit-row-detail"]');
    expect(toggles[0]?.getAttribute("aria-expanded")).toBe("true");
    expect(detail?.textContent).toContain("post_id");
    expect(detail?.textContent).toContain("p-1");
    expect(detail?.textContent).toContain("approve");
    await click(toggles[1] as HTMLElement);
    expect(host.querySelectorAll('[data-testid="audit-row-detail"]')[1]?.textContent).toContain(
      "No further details",
    );
    await click(toggles[0] as HTMLElement);
    expect(host.querySelectorAll('[data-testid="audit-row-detail"]')).toHaveLength(1);
  });
});

describe("the organization audit log shows where each entry happened", () => {
  it("has a workspace column with the workspace's name, and Organization for an entry of the organization itself", async () => {
    stubAuditApi({
      workspaces: uuidWorkspaces(),
      orgLog: () =>
        auditPage([auditRow(1, { workspace_id: CONNECT_WS }), auditRow(2, { workspace_id: null })]),
    });
    const { host } = await openApp("/o/o1/audit");
    await settle();
    const heads = [...host.querySelectorAll("thead th")].map((th) => th.textContent);
    expect(heads).toContain("Workspace");
    const cells = [...host.querySelectorAll('[data-testid="audit-row-workspace"]')].map(
      (td) => td.textContent,
    );
    expect(cells).toEqual(["Acme Connect", "Organization"]);
    closeApp();
    const { host: own } = await visit({ log: () => auditPage([auditRow(1)]) });
    expect([...own.querySelectorAll("thead th")].map((th) => th.textContent)).not.toContain("Workspace");
  });
});

const withFloor = (role: "owner" | "admin", extra: Parameters<typeof stubAuditApi>[0] = {}) =>
  stubAuditApi({
    workspaces: uuidWorkspaces(),
    organizations: () =>
      json({
        data: [{ id: "o1", name: "Acme Agency", slug: "acme", type: "agency", org_role: role }],
        meta: { next_cursor: null },
      }),
    orgLog: () => auditPage([]),
    floor: () => json({ data: { floor_months: 12 } }),
    ...extra,
  });

describe("the organization retention floor on O-09", () => {
  it("is offered to an owner only, says what a chosen floor does, and saves with a step-up", async () => {
    let verified = false;
    let saved = 12;
    const stub = withFloor("owner", {
      verifyPassword: () => {
        verified = true;
        return json({ status: true });
      },
      floor: () => json({ data: { floor_months: saved } }),
      saveFloor: (_query, body) => {
        if (!verified) return refusal("step_up_required", 403);
        saved = (body as { months: number }).months;
        return json({ data: { months: saved } });
      },
    });
    const { host } = await openApp("/o/o1/audit");
    await settle();
    const panel = () => host.querySelector('[data-testid="audit-floor"]');
    expect(panel()?.textContent).toContain("12 months");
    pick(panel() as HTMLElement, "Keep every workspace's entries for at least", "3 years");
    await settle();
    expect(host.querySelector('[data-testid="audit-floor-preview"]')?.textContent).toContain(
      "every workspace keeps its entries for at least 36 months",
    );
    await press(host, "audit-floor-save");
    await settle();
    await confirmPassword();
    expect(callsTo(stub, "PUT", "audit-retention-floor")).toHaveLength(2);
    expect(panel()?.textContent).toContain("36 months");
  });

  it("sits above the log, so the retention rule is read before the entries", async () => {
    withFloor("owner");
    const { host } = await openApp("/o/o1/audit");
    await settle();
    const panel = host.querySelector('[data-testid="audit-floor"]') as Node;
    const log = host.querySelector('[data-testid="audit-log"]') as Node;
    expect(panel.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is not offered to an admin, who may read the log but not change the floor", async () => {
    withFloor("admin");
    const { host } = await openApp("/o/o1/audit");
    await settle();
    expect(host.querySelector('[data-testid="audit-log"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="audit-floor"]')).toBeNull();
  });
});

describe("what a screen reader hears of a verify run", () => {
  const daysOf = (count: number, broken: number) =>
    Array.from({ length: count }, (_, n) =>
      n < broken
        ? { day: `2026-11-${String(10 + n)}`, state: "broken", first_broken_id: "row-9" }
        : { day: `2026-11-${String(10 + n)}`, state: "verified" },
    );
  const region = (host: ParentNode) =>
    host.querySelector<HTMLElement>('[data-testid="audit-verify"] [role="status"]');

  it("has its status region before Verify is pressed, and still has it beside the alert after a failure", async () => {
    const { host } = await visit({ verify: () => refusal("service_unavailable", 503) });
    expect(region(host)).not.toBeNull();
    await press(host, "audit-verify-run");
    await settle();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(region(host)).not.toBeNull();
  });

  it.each([
    [1, 0, "1 day checked, 0 broken"],
    [2, 1, "2 days checked, 1 broken"],
    [11, 2, "11 days checked, 2 broken"],
  ])(
    "says the count of %i days and %i broken in the status region in English",
    async (count, broken, said) => {
      const { host } = await visit({ verify: () => json({ data: daysOf(count, broken) }) });
      await press(host, "audit-verify-run");
      await settle();
      expect(region(host)?.textContent).toContain(said);
      expect(region(host)?.querySelectorAll('[data-testid="audit-verify-day"]')).toHaveLength(count);
    },
  );

  it.each([
    [0, "zero", "لم يُفحص أي يوم، ولا يوم مكسور"],
    [1, "one", "فُحص يوم واحد، ولا يوم مكسور"],
    [2, "two", "فُحص يومان، ولا يوم مكسور"],
    [3, "few", "فُحصت 3 أيام، ولا يوم مكسور"],
    [11, "many", "فُحص 11 يومًا، ولا يوم مكسور"],
    [100, "other", "فُحص 100 يوم، ولا يوم مكسور"],
  ])(
    "says %i days in the Arabic %s form and keeps focus on the Verify button",
    async (count, _form, said) => {
      const { host } = await visit({ verify: () => json({ data: daysOf(count, 0) }) }, "ar");
      const button = host.querySelector<HTMLElement>('[data-testid="audit-verify-run"]') as HTMLElement;
      button.focus();
      await press(host, "audit-verify-run");
      await settle();
      expect(document.activeElement).toBe(button);
      expect(host.querySelector('[data-testid="audit-verify-count"]')?.textContent).toBe(said);
    },
  );
});

describe("the first broken row of a verify run", () => {
  const daysOf = (count: number) =>
    Array.from({ length: count }, (_, n) => ({
      day: `2026-11-${String(10 + n)}`,
      state: "broken",
      first_broken_id: "row-9",
    }));

  it("isolates the first broken row id from the sentence around it", async () => {
    const { host } = await visit({ verify: () => json({ data: daysOf(1) }) });
    await press(host, "audit-verify-run");
    await settle();
    const id = [...host.querySelectorAll<HTMLElement>('[data-testid="audit-verify-day"] [dir="ltr"]')].find(
      (one) => one.textContent === "row-9",
    );
    expect(id).toBeDefined();
  });
});

describe("the page in Arabic", () => {
  it("has the title, the columns and the actions in Arabic", async () => {
    const { host } = await visit({ log: () => auditPage([auditRow(1)]) }, "ar");
    expect(host.querySelector("h1")?.textContent).toBe("سجل التدقيق");
    expect(host.querySelector("thead th")?.textContent).toBe("متى");
    expect(host.querySelector('[data-testid="audit-verify-run"]')?.textContent).toBe("تحقّق");
    expect(rows(host)).toHaveLength(1);
  });
});
