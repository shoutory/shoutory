import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  refusal,
  settle,
} from "../../../../test/support/app";
import { REQ, requestView, stubApprovalApi } from "../../../../test/support/approval-api";
import { allById, byId, type Call, callsOf, field, typeInto } from "../../../../test/support/composer-api";

// The request screen: the request as it will publish, the decisions the signed-in member may take, and what each one says it does.
afterEach(() => {
  localStorage.removeItem("shoutory.zone");
  localStorage.removeItem("shoutory.digits");
  closeApp();
});

const text = () => (document.body.textContent ?? "").replace(/[⁨⁩]/g, "");
const pressed = (id: string) => byId(id)?.getAttribute("aria-disabled") === "true";

type Answer = (call: Call) => Response | Promise<Response> | undefined;

async function open(
  view: Record<string, unknown>,
  answer: Answer = () => undefined,
  options: { locale?: "en" | "ar"; role?: string } = {},
) {
  const stub = stubApprovalApi({
    ...(options.role ? { role: options.role } : {}),
    answer: (call) => {
      const own = answer(call);
      if (own !== undefined) return own;
      return call.method === "GET" && call.path === `approval-requests/${REQ(1)}`
        ? json({ data: view })
        : undefined;
    },
  });
  const opened = await openApp(`/w/w1/approvals/${REQ(1)}`, options.locale ?? "en");
  await settle();
  return { stub, ...opened };
}

const decide = (call: { method: string; path: string }) =>
  call.method === "POST" && call.path.endsWith("/decide");

const DECIDED_AT = "2099-06-01T09:00:00.000Z";
const decision = (over: Record<string, unknown>) => ({
  step_no: 1,
  decision: "approve",
  comment: null,
  decided_at: DECIDED_AT,
  name: "Mona",
  former_member: false,
  client: false,
  handed_by: null,
  ...over,
});

const byClient = (name: string | null, handed_by: Record<string, unknown> | null) =>
  decision({ client: true, name, handed_by });
const DANA = { name: "Dana", former_member: false };

describe("a client's decision", () => {
  it.each([
    ["through a copied link", byClient("Acme Client", DANA), "Acme Client approved, handed over by Dana"],
    ["with no name", byClient(null, DANA), "Client approved, handed over by Dana"],
    [
      "when the maker has left",
      byClient("Acme Client", { name: null, former_member: true }),
      "Acme Client approved, handed over by former member",
    ],
    ["through a mailed link", byClient("Acme Client", null), "Acme Client approved"],
  ])("names the client, and who handed the link over, %s", async (_name, row, words) => {
    await open(requestView({ decisions: [row] }));
    const shown = byId("approval-decision")?.textContent?.replace(/[⁦-⁩]/g, "") ?? "";
    expect(shown.startsWith(words)).toBe(true);
    expect(shown.includes("handed over")).toBe(words.includes("handed over"));
  });
});

describe("a decision already made", () => {
  it("an approval reads as approved, with the approver's name", async () => {
    await open(requestView({ decisions: [decision({})] }));
    expect(byId("approval-decision")?.textContent).toContain("approved");
  });
});

describe("what the request shows", () => {
  it("shows each target as it will publish, with the defaults marked and the alt text", async () => {
    await open(requestView());
    expect(byId("approval-text")?.textContent).toBe("Hello world");
    expect(byId("approval-alt")?.textContent).toBe("a chart");
    const settings = allById("approval-setting").map((one) => one.textContent ?? "");
    expect(settings[0]).not.toContain("default");
    expect(settings[1]).toContain("default");
    expect(byId("approval-steps")?.textContent).toContain("Mona, former member");
    expect(byId("approval-state")?.dataset.state).toBe("open");
  });

  it("points to the newer version when the request was replaced, and turns the decisions off when stale", async () => {
    await open(
      requestView({
        state: "invalidated",
        closed_reason: "superseded",
        successor_request_id: REQ(2),
        successor_version_no: 3,
        can_decide: false,
      }),
    );
    const link = byId("approval-successor") as HTMLAnchorElement;
    expect(link.textContent).toContain("Review version 3");
    expect(link.getAttribute("href")).toBe(`/w/w1/approvals/${REQ(2)}`);
    closeApp();
    await open(requestView({ stale: true, can_decide: false, decide_reason: "stale" }));
    expect(byId("approval-stale")).not.toBeNull();
    for (const id of ["approval-approve", "approval-reject", "approval-request-changes"]) {
      expect(pressed(id)).toBe(true);
    }
  });

  it("says why neither the writer nor the sender can approve the post", async () => {
    await open(requestView({ can_decide: false, decide_reason: "own_post" }));
    expect(pressed("approval-approve")).toBe(true);
    expect(text()).toContain("You wrote this post or sent it for approval");
  });

  it("offers withdraw only when the server says the member may", async () => {
    await open(requestView());
    expect(byId("approval-withdraw")).toBeNull();
    closeApp();
    await open(requestView({ can_withdraw: true }));
    expect(byId("approval-withdraw")).not.toBeNull();
  });
});

describe("commenting while reviewing", () => {
  it.each([
    ["the sent text is the draft's", true, 1],
    ["the sent text differs from the draft's", false, 0],
  ])("offers a comment on the selection only when %s", async (_name, isDraft, count) => {
    const [base] = requestView().variants;
    await open(requestView({ variants: [{ ...base, text_is_draft: isDraft }] }));
    expect(allById("comment-on-selection")).toHaveLength(count);
  });
});

describe("the comments of the request's post", () => {
  it("shows a comment sent from the request screen in its list and says it was sent", async () => {
    let rows: unknown[] = [];
    const { stub } = await open(requestView(), (call) => {
      if (!call.path.endsWith("/comments")) return undefined;
      if (call.method === "POST") return json({ data: { id: "c1" } }, 201);
      return json({ data: rows, meta: { next_cursor: null } });
    });
    expect(byId("comments-empty")).not.toBeNull();
    await click(byId("comment-whole-post") as HTMLElement);
    await settle();
    typeInto(field("comment-body"), "Check the date");
    rows = [
      {
        id: "c1",
        version_id: requestView().version_id,
        anchor: null,
        anchor_state: null,
        author_kind: "member",
        visibility: "team",
        can_change_visibility: true,
        body: "Check the date",
        suggestion: null,
        applied_version_id: null,
        resolved_at: null,
        created_at: "2026-12-04T10:00:00.000Z",
      },
    ];
    await click(byId("comment-send") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", "/comments")).toHaveLength(1);
    expect(byId("comment")?.textContent).toContain("Check the date");
    expect(byId("approval-said")?.textContent).toBe("Comment sent.");
  });
});

describe("the words of the request screen", () => {
  it("names the post type and the language in words and never prints a raw value", async () => {
    const [base] = requestView().variants;
    await open(
      requestView({
        variants: [
          {
            ...base,
            post_type: "multi_image",
            locale: "ar",
            settings: [
              { key: "audience", value: { ids: ["x1"] }, source: "set" },
              { key: "topics", value: ["news", "sport"], source: "set" },
            ],
          },
        ],
      }),
    );
    const card = byId("approval-variant")?.textContent ?? "";
    expect(card).toContain("Several images");
    expect(card).toContain("Arabic");
    expect(card).toContain("news, sport");
    expect(card).not.toContain("multi_image");
    expect(card).not.toMatch(/[{}]/);
  });
});

describe("the settings of the request screen", () => {
  it("shows the warning the network marks before the text, and names settings in words", async () => {
    const [base] = requestView().variants;
    const settings = [
      { key: "tag", value: "Plot", source: "set" },
      { key: "visibility", value: "private", source: "set" },
    ];
    const provider = { id: "tag_net", display_name: "Tag Net", warning_setting: "tag" };
    await open(requestView({ variants: [{ ...base, settings }] }), (call) => {
      if (call.path === "providers") return json({ data: [provider] });
      if (!call.path.startsWith("channels")) return undefined;
      const row = { id: base?.channel.id, provider_id: "tag_net", display_name: "Studio" };
      return json({ data: [row], meta: { next_cursor: null } });
    });
    const warning = byId("approval-warning");
    expect(warning?.textContent).toContain("Plot");
    expect(warning?.compareDocumentPosition(byId("approval-text") as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const listed = allById("approval-setting").map((one) => one.textContent ?? "");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toContain("Who can see it");
    expect(listed[0]).toContain("Followers only");
  });

  it("shows the card of a link with its picture and a safe link", async () => {
    const [base] = requestView().variants;
    const image = { media_id: "0190a000-0000-7000-8000-0000000001a1", sha256: "a".repeat(64) };
    const card = { uri: "https://example.com/a", title: "Page title", description: "Words", image };
    await open(requestView({ variants: [{ ...base, media: [], card }] }));
    const shown = byId("link-card");
    expect(shown?.textContent).toContain("Page title");
    expect(shown?.querySelector("img")?.getAttribute("src")).toBe(
      `/api/v1/workspaces/w1/media/${image.media_id}/derivatives/thumb`,
    );
    expect(shown?.querySelector("a")?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("renders in Arabic", async () => {
    await open(requestView(), undefined, { locale: "ar" });
    expect(text()).toContain("طلب الموافقة");
    expect(byId("approval-text")?.getAttribute("dir")).toBe("auto");
  });
});

describe("a picture the channel gets in a smaller copy", () => {
  it.each([
    ["ready", "ready", true],
    ["still being made", "pending", false],
  ])("says so while the copy is %s", async (_title, state, linked) => {
    const [base] = requestView().variants;
    const id = "0190a000-0000-7000-8000-0000000001a2";
    const media = [{ media_id: id, alt_text: null, crop: null, profile: "fit-9-9" }];
    const facts = { id, file_name: "p.png", mime: "image/png", state: "ready", reject_reason: null };
    await open(requestView({ variants: [{ ...base, media }] }), (call) =>
      call.path === `media/${id}`
        ? json({
            data: { ...facts, tags: [], alt_text: null, derivatives: { "fit-9-9": state }, actions: [] },
          })
        : undefined,
    );
    expect(byId("copy-note")?.textContent).toContain("smaller copy");
    expect(byId("copy-note")?.querySelector("a")?.getAttribute("href")).toBe(
      linked ? `/api/v1/workspaces/w1/media/${id}/derivatives/fit-9-9` : undefined,
    );
  });
});

describe("the time a target goes out", () => {
  it.each(["en", "ar"] as const)(
    "ends with the zone name the formatter wrote, and no zone id (%s)",
    async (locale) => {
      await open(requestView(), undefined, { locale });
      const schedule = byId("approval-schedule");
      const written = schedule?.querySelector("time")?.textContent ?? "";
      expect(written).not.toBe("");
      expect(schedule?.textContent?.endsWith(written)).toBe(true);
      expect(schedule?.textContent).not.toContain("Africa/Cairo");
    },
  );
});

describe("the times of a decision, in the saved zone", () => {
  const zoned = (element: Element | null) => element?.querySelector("time")?.textContent ?? "";

  it("writes the decision line in the zone the person saved, not the zone of the run", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Dubai");
    await open(requestView({ decisions: [decision({})] }));
    expect(zoned(byId("approval-decision"))).toContain("GMT+4");
    expect(zoned(byId("approval-decision"))).not.toContain("UTC");
  });

  it("writes the undo-until time of the impact dialog in the saved zone", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Dubai");
    await open(requestView({ undo_until: "2099-06-01T06:00:00.000Z" }));
    await click(byId("approval-undo") as HTMLElement);
    await settle();
    expect(zoned(byId("approval-impact"))).toContain("GMT+4");
    expect(zoned(byId("approval-impact"))).not.toContain("UTC");
  });
});

describe("the version number in the approved message", () => {
  it("follows the Arabic-Indic digit setting", async () => {
    localStorage.setItem("shoutory.digits", "arab");
    await open(requestView(), (call) =>
      decide(call) ? json({ data: { outcome: "approved", request_state: "approved" } }) : undefined,
    );
    await click(byId("approval-approve") as HTMLElement);
    await settle();
    expect(byId("approval-said")?.textContent).toContain("Approved version ٢.");
  });
});

describe("loading and failing", () => {
  it("says it could not load, and shows the forbidden page for a 403", async () => {
    await open({}, (call) =>
      call.path.startsWith("approval-requests/") ? refusal("service_unavailable", 503) : undefined,
    );
    expect(text()).toContain("We could not load this request");
    closeApp();
    await open({}, (call) =>
      call.path.startsWith("approval-requests/") ? refusal("forbidden", 403) : undefined,
    );
    expect(byId("approval-request")).toBeNull();
    expect(text()).not.toContain("We could not load this request");
  });
});

describe("deciding a request over an agent's daily limit", () => {
  it("asks for the password, uses its own route and offers no request for changes", async () => {
    let tries = 0;
    const { stub } = await open(requestView({ kind: "budget" }), (call) => {
      if (!(call.method === "POST" && call.path.includes("budget-requests/"))) return undefined;
      tries += 1;
      return tries === 1
        ? refusal("step_up_required", 403, { method: "password" })
        : json({ data: { outcome: "approved" } });
    });
    expect(byId("approval-request-changes")).toBeNull();
    await click(byId("approval-approve") as HTMLElement);
    await settle();
    await confirmPassword();
    expect(callsOf(stub, "POST", "/budget-requests/")).toHaveLength(2);
    expect(callsOf(stub, "POST", "/budget-requests/")[1]?.body).toEqual({ decision: "approve" });
    expect(callsOf(stub, "POST", "approval-requests/")).toHaveLength(0);
  });
});

describe("deciding", () => {
  it("approves with the version it names and tells which version was approved", async () => {
    const { stub } = await open(requestView(), (call) =>
      decide(call) ? json({ data: { outcome: "approved", request_state: "approved" } }) : undefined,
    );
    await click(byId("approval-approve") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", "/decide")[0]?.body).toEqual({ decision: "approve" });
    expect(byId("approval-said")?.textContent).toContain("Approved version 2.");
  });

  it("says only 'Approved.' for a request to delete", async () => {
    await open(requestView({ kind: "delete" }), (call) =>
      decide(call) ? json({ data: { outcome: "approved", request_state: "approved" } }) : undefined,
    );
    await click(byId("approval-approve") as HTMLElement);
    await settle();
    expect(byId("approval-said")?.textContent).toBe("Approved.");
  });

  it.each([
    ["approval-reject", "reject"],
    ["approval-request-changes", "request_changes"],
  ])("%s needs a note and sends it", async (button, decision) => {
    const { stub } = await open(requestView(), (call) =>
      decide(call) ? json({ data: { outcome: "rejected", request_state: "rejected" } }) : undefined,
    );
    await click(byId(button) as HTMLElement);
    await settle();
    expect(pressed("approval-dialog-confirm")).toBe(true);
    await click(byId("approval-dialog-confirm") as HTMLElement);
    expect(callsOf(stub, "POST", "/decide")).toHaveLength(0);
    typeInto(field("approval-note") as HTMLTextAreaElement, "Fix the date");
    await settle();
    await click(byId("approval-dialog-confirm") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", "/decide")[0]?.body).toEqual({ decision, note: "Fix the date" });
  });

  it("tells that every approver decides again before an approval is undone", async () => {
    const { stub } = await open(requestView({ undo_until: "2099-06-01T06:00:00.000Z" }), (call) =>
      call.method === "POST" && call.path.endsWith("/undo") ? json({ data: {} }) : undefined,
    );
    await click(byId("approval-undo") as HTMLElement);
    await settle();
    expect(byId("approval-impact")?.textContent).toContain("every approver decides again");
    await click(byId("approval-dialog-confirm") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", "/undo")).toHaveLength(1);
  });
});

describe("withdrawing", () => {
  it("withdraws the request and says it is withdrawn", async () => {
    const { stub } = await open(requestView({ can_withdraw: true }), (call) =>
      call.method === "POST" && call.path.endsWith("/withdraw") ? json({ data: {} }) : undefined,
    );
    await click(byId("approval-withdraw") as HTMLElement);
    await settle();
    expect(byId("approval-impact")?.textContent).toContain("Nothing is deleted");
    expect(byId("approval-impact")?.textContent).toContain("back to draft");
    await click(byId("approval-dialog-confirm") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", "/withdraw")).toHaveLength(1);
    expect(byId("approval-said")?.textContent).toContain("The request is withdrawn.");
  });
});

describe("what withdrawing a change to a published post says", () => {
  it.each(["edit", "delete"])("says the published post stays for a %s request", async (kind) => {
    await open(requestView({ kind, can_withdraw: true }));
    await click(byId("approval-withdraw") as HTMLElement);
    await settle();
    const said = byId("approval-impact")?.textContent ?? "";
    expect(said).toContain("the published post stays as it is");
    expect(said).not.toContain("draft");
  });
});

describe("when a decision cannot go through", () => {
  it.each([
    ["delete_window_closed", "conflict", 409, "no longer allows this delete"],
    ["capability_missing", "unprocessable_content", 422, "can no longer do this"],
  ])("says in words why a %s refusal stops the approval", async (reason, code, status, words) => {
    await open(requestView(), (call) => (decide(call) ? refusal(code, status, { reason }) : undefined));
    await click(byId("approval-approve") as HTMLElement);
    await settle();
    expect(text()).toContain(words);
    expect(text()).not.toContain(reason);
  });

  it("says the request changed when someone decided first, and reads it again", async () => {
    const { stub } = await open(requestView(), (call) =>
      decide(call) ? refusal("conflict", 409, { reason: "already_decided" }) : undefined,
    );
    await click(byId("approval-approve") as HTMLElement);
    await settle();
    expect(text()).toContain("changed before your answer arrived");
    expect(text()).toContain("already decided");
    expect(stub.mock.calls.filter(([url]) => url.endsWith(`approval-requests/${REQ(1)}`))).toHaveLength(2);
  });

  it("sends nothing while offline and says why", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    const { stub } = await open(requestView());
    expect(pressed("approval-approve")).toBe(true);
    await click(byId("approval-approve") as HTMLElement);
    expect(callsOf(stub, "POST", "/decide")).toHaveLength(0);
    vi.restoreAllMocks();
  });
});
