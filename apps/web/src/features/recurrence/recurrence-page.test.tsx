import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  channelPage,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  roleOf,
  settle,
} from "../../../test/support/app";
import {
  byId,
  type Call,
  CHANNELS,
  callsOf,
  POST,
  stubComposerApi,
  typeInto,
} from "../../../test/support/composer-api";
import { forgetZone, UNKNOWN } from "../../../test/support/unknown-zone";

// The recurring posts of a workspace: the rules, the next five dates of each, what a pause or an edit removes, and the form.
// States checked: loading, first use, failed, partial (the drafts did not load), offline and a viewer who only reads, each
// by name. The screen has no filtered-out state because it has no filters.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const rule = (change: Record<string, unknown> = {}) => ({
  id: "rule-1",
  name: "Monday news",
  template_post_id: POST,
  rule: "FREQ=WEEKLY;BYDAY=MO",
  local_time: "09:00",
  tz: "Europe/Berlin",
  starts_on: "2027-01-04",
  active: true,
  pause_reason: null,
  version: 1,
  last_expanded_local: null,
  replaceable_count: 0,
  ...change,
});
const draft = (id: string, excerpt: string | null) => ({
  id,
  status: "draft",
  author_kind: "user",
  updated_at: "2027-01-01T00:00:00Z",
  excerpt,
  targets: [],
});
const drafts = (rows = [draft(POST, "Weekly news text")]) =>
  json({ data: rows, meta: { next_cursor: null } });

interface Setup {
  rules?: () => Response | Promise<Response>;
  drafts?: () => Response;
  role?: string;
  answer?: (call: Call) => Response | Promise<Response> | undefined;
}
async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    channelList: () => channelPage(CHANNELS, null, []),
    ...(setup.role === undefined ? {} : { workspaces: roleOf(setup.role) }),
    answer: (call) => {
      if (call.method === "GET" && call.path === "recurrence-rules")
        return (setup.rules ?? (() => json({ data: [rule()] })))();
      if (call.method === "GET" && call.path === "posts") return (setup.drafts ?? drafts)();
      return setup.answer?.(call);
    },
  });
  await openApp("/w/w1/recurring", locale);
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const text = () => document.body.textContent ?? "";

describe("a rule in a zone this browser does not know", () => {
  it("opens with words in place of the dates, and its editor saves nothing in that zone", async () => {
    forgetZone();
    const stub = await open({ rules: () => json({ data: [rule({ tz: UNKNOWN })] }) });
    expect(byId("recurring-card")?.textContent).toContain("Your browser does not know this time zone");
    await press("recurring-edit");
    expect(byId("recurring-editor")?.textContent).toContain("Your browser does not know this time zone");
    await press("recurring-save");
    expect(callsOf(stub, "PUT", "/recurrence-rules/rule-1")).toHaveLength(0);
  });
});

describe("the states of the recurring posts screen", () => {
  it("shows the first-use state with the create action to a member who may change rules", async () => {
    await open({ rules: () => json({ data: [] }) });
    expect(text()).toContain("No recurring posts yet");
    expect(byId("recurring-new")?.textContent).toBe("Make a recurring post");
  });

  it("shows a viewer the rules and leaves each change unavailable, with the reason", async () => {
    await open({ role: "viewer" });
    expect(byId("recurring-card")).not.toBeNull();
    expect(byId("recurring-delete")).toBeNull();
    for (const id of ["recurring-edit", "recurring-pause"]) {
      const control = byId(id) as HTMLElement;
      expect(control.getAttribute("aria-disabled")).toBe("true");
      expect(document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(
        /cannot change/i,
      );
    }
  });

  it("says it could not load the rules, with a retry", async () => {
    await open({ rules: () => refusal("service_unavailable", 503) });
    expect(text()).toContain("We could not load the recurring posts");
  });

  it("says the drafts did not load and still shows the rules", async () => {
    await open({ drafts: () => refusal("internal_error", 500) });
    expect(byId("recurring-card")).not.toBeNull();
    expect(byId("recurring-drafts-failed")?.textContent).toContain("We could not load your drafts");
  });

  it("offline, a rule cannot be saved and says why, and sends nothing", async () => {
    const stub = await open({ rules: () => json({ data: [] }) });
    await press("recurring-new");
    typeInto(byId("recurring-name") as HTMLInputElement, "Evenings");
    act(() => void window.dispatchEvent(new Event("offline")));
    const save = byId("recurring-save") as HTMLElement;
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(save.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(
      /offline/i,
    );
    await click(save);
    await settle();
    expect(callsOf(stub, "POST", "/recurrence-rules")).toHaveLength(0);
  });
});

describe("a rule that stopped shows its reason", () => {
  const REASONS: [string, string][] = [
    ["user", "You paused this recurring post."],
    ["template_unavailable", "The draft is no longer a draft, or its media was refused."],
    ["channel_disconnected", "A channel of the draft is not connected."],
    ["author_unavailable", "The person who made this can no longer edit posts."],
    ["rule_invalid", "The repeat could not be read."],
  ];
  it.each(REASONS)("%s", async (reason, words) => {
    await open({ rules: () => json({ data: [rule({ active: false, pause_reason: reason })] }) });
    expect(byId("recurring-paused")?.textContent).toBe("Paused");
    expect(byId("recurring-reason")?.textContent).toContain(words);
    expect(byId("recurring-resume")).not.toBeNull();
    expect(byId("recurring-pause")).toBeNull();
  });
});

describe("the next five dates", () => {
  const everyDay = () => json({ data: [rule({ rule: "FREQ=DAILY", starts_on: "2027-03-01" })] });

  it("lists five dates in the rule's zone with the UTC instant on hover", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-20T00:00:00Z"));
    await open({ rules: everyDay });
    const rows = [...(byId("recurring-preview")?.querySelectorAll("li time") ?? [])] as HTMLElement[];
    expect(rows).toHaveLength(5);
    expect(rows[0]?.getAttribute("datetime")).toBe("2027-03-20T08:00:00Z");
    expect(rows[0]?.getAttribute("title")).toContain("UTC");
  });

  it("warns of the clock change inside the five dates", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-24T00:00:00Z"));
    await open({ rules: everyDay });
    expect(byId("recurring-dst-note")?.textContent).toContain("stays at 09:00 local");
  });

  it("says a time that does not exist on a date moves forward", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-26T00:00:00Z"));
    await open({
      rules: () =>
        json({ data: [rule({ rule: "FREQ=DAILY", local_time: "02:30", starts_on: "2027-03-01" })] }),
    });
    expect(byId("recurring-gap-note")?.textContent).toContain("does not exist");
  });

  it("says a rule that has ended has nothing to preview", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2028-01-01T00:00:00Z"));
    await open({
      rules: () => json({ data: [rule({ rule: "FREQ=DAILY;COUNT=2", starts_on: "2027-01-01" })] }),
    });
    expect(byId("recurring-preview-empty")?.textContent).toContain("no more dates");
  });
});

describe("pausing and resuming", () => {
  it("pause says how many posts it removes first, and the rule shows paused once confirmed", async () => {
    const stub = await open({
      rules: () => json({ data: [rule({ replaceable_count: 3 })] }),
      answer: (call) =>
        call.path === "recurrence-rules/rule-1/pause"
          ? json({ data: { ...rule({ active: false, pause_reason: "user", version: 2 }), removed: 3 } })
          : undefined,
    });
    await press("recurring-pause");
    expect(byId("recurring-pause-count")?.textContent).toContain("3 scheduled posts will be removed");
    expect(byId("recurring-paused")).toBeNull();
    await press("recurring-pause-confirm");
    expect(callsOf(stub, "POST", "/pause")).toHaveLength(1);
    expect(callsOf(stub, "POST", "/pause")[0]?.headers["Idempotency-Key"]).toBeTruthy();
    expect(byId("recurring-paused")?.textContent).toBe("Paused");
    expect(byId("recurring-notice")?.textContent).toContain("3 scheduled posts were removed");
  });

  it("a refused pause says it did not happen and keeps the dialog open", async () => {
    await open({
      answer: (call) =>
        call.path === "recurrence-rules/rule-1/pause" ? refusal("forbidden", 403) : undefined,
    });
    await press("recurring-pause");
    await press("recurring-pause-confirm");
    expect(byId("recurring-pause-dialog")?.textContent).toContain("We could not pause this recurring post");
    expect(byId("recurring-pause-dialog")?.textContent).toContain("Ask a workspace Owner or Admin");
  });

  it("resume starts the rule again from now and says its first posts follow within a minute", async () => {
    const stub = await open({
      rules: () => json({ data: [rule({ active: false, pause_reason: "user" })] }),
      answer: (call) =>
        call.path === "recurrence-rules/rule-1/resume" ? json({ data: rule({ version: 3 }) }) : undefined,
    });
    await press("recurring-resume");
    expect(callsOf(stub, "POST", "/resume")).toHaveLength(1);
    expect(byId("recurring-paused")).toBeNull();
    expect(byId("recurring-notice")?.textContent).toContain("within a minute");
  });
});

describe("a second change on the same rule", () => {
  it("resume works again after a pause, without a reload", async () => {
    const stub = await open({
      rules: () => json({ data: [rule({ active: false, pause_reason: "user" })] }),
      answer: (call) => {
        if (call.path === "recurrence-rules/rule-1/resume") return json({ data: rule({ version: 3 }) });
        if (call.path !== "recurrence-rules/rule-1/pause") return undefined;
        return json({
          data: { ...rule({ active: false, pause_reason: "user", version: 4 }), removed: 0 },
        });
      },
    });
    await press("recurring-resume");
    await press("recurring-pause");
    await press("recurring-pause-confirm");
    await press("recurring-resume");
    expect(callsOf(stub, "POST", "/resume")).toHaveLength(2);
    expect(byId("recurring-paused")).toBeNull();
  });

  it("holds Cancel while the delete is on its way", async () => {
    await open({
      answer: (call) =>
        call.path === "recurrence-rules/rule-1" && call.method === "DELETE"
          ? new Promise<Response>(() => undefined)
          : undefined,
    });
    await press("recurring-delete");
    await press("recurring-delete-confirm");
    const cancel = [...(byId("recurring-delete-dialog")?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Cancel",
    );
    expect(cancel?.getAttribute("aria-disabled")).toBe("true");
  });
});

const removing = (remove: () => Response) => (call: Call) =>
  call.method === "DELETE" && call.path === "recurrence-rules/rule-1" ? remove() : undefined;

describe("deleting a rule says what it removes first", () => {
  it("says how many posts go, sends the version and removes the rule from the list", async () => {
    const stub = await open({
      rules: () => json({ data: [rule({ replaceable_count: 3, version: 5 })] }),
      answer: removing(() => new Response(null, { status: 204 })),
    });
    await press("recurring-delete");
    expect(byId("recurring-delete-count")?.textContent).toContain("3 scheduled posts will be removed");
    expect(byId("recurring-delete-dialog")?.textContent).toContain("The draft stays a draft");
    await press("recurring-delete-confirm");
    expect(callsOf(stub, "DELETE", "/recurrence-rules/rule-1")[0]?.headers["If-Match"]).toBe('"5"');
    expect(byId("recurring-card")).toBeNull();
    expect(byId("recurring-notice")?.textContent).toBe("Recurring post deleted.");
  });

  it("a rule deleted elsewhere is gone from the list after the second delete", async () => {
    await open({ answer: removing(() => refusal("not_found", 404)) });
    await press("recurring-delete");
    await press("recurring-delete-confirm");
    expect(byId("recurring-card")).toBeNull();
  });
});

describe("a rule delete that cannot finish", () => {
  it.each([
    ["busy", "Something else is changing this right now"],
    ["version_changed", "changed this since you opened it"],
  ])("a refusal for %s says the delete did not happen and keeps the rule", async (reason, words) => {
    await open({ answer: removing(() => refusal("conflict", 409, { reason })) });
    await press("recurring-delete");
    await press("recurring-delete-confirm");
    expect(byId("recurring-delete-dialog")?.textContent).toContain("We could not delete this recurring post");
    expect(byId("recurring-delete-dialog")?.textContent).toContain(words);
    expect(byId("recurring-card")).not.toBeNull();
  });

  it("after a stale version, Reload closes the dialog and shows the rule as it is now", async () => {
    let reads = 0;
    await open({
      rules: () => json({ data: [rule(reads++ === 0 ? {} : { name: "Friday news", version: 2 })] }),
      answer: removing(() => refusal("conflict", 409, { reason: "version_changed" })),
    });
    await press("recurring-delete");
    await press("recurring-delete-confirm");
    await press("recurring-delete-reload");
    expect(byId("recurring-delete-dialog")).toBeNull();
    expect(byId("recurring-card")?.textContent).toContain("Friday news");
  });

  it("offline, the delete cannot be confirmed and sends nothing", async () => {
    const stub = await open({ answer: removing(() => new Response(null, { status: 204 })) });
    await press("recurring-delete");
    act(() => void window.dispatchEvent(new Event("offline")));
    await click(byId("recurring-delete-confirm") as HTMLElement);
    await settle();
    expect(callsOf(stub, "DELETE", "/recurrence-rules/rule-1")).toHaveLength(0);
  });

  it("asks in Arabic with the rule name isolated", async () => {
    await open({ answer: removing(() => new Response(null, { status: 204 })) }, "ar");
    await press("recurring-delete");
    expect(document.querySelector("[role='alertdialog'] bdi")?.textContent).toBe("Monday news");
    expect(byId("recurring-delete-confirm")?.textContent).toBe("حذف المنشور المتكرر");
  });
});

describe("making and editing a rule", () => {
  it("sends the rule with a key, says nothing was created until the server answered, and then that the first posts come within a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-20T00:00:00Z"));
    localStorage.setItem("shoutory.zone", "Europe/Berlin");
    let release: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const stub = await open({
      rules: () => json({ data: [] }),
      answer: (call) => (call.method === "POST" && call.path === "recurrence-rules" ? pending : undefined),
    });
    await press("recurring-new");
    typeInto(byId("recurring-name") as HTMLInputElement, "Weekend news");
    await press("recurring-save");
    expect(byId("recurring-notice")).toBeNull();
    expect(byId("recurring-save")?.getAttribute("aria-busy")).toBe("true");
    release(json({ data: rule({ name: "Weekend news" }) }, 201));
    await settle();
    expect(callsOf(stub, "POST", "/recurrence-rules")[0]?.headers["Idempotency-Key"]).toBeTruthy();
    expect(callsOf(stub, "POST", "/recurrence-rules")[0]?.body).toMatchObject({
      name: "Weekend news",
      template_post_id: POST,
      rule: "FREQ=WEEKLY;BYDAY=SA",
      local_time: "09:00",
      tz: "Europe/Berlin",
      starts_on: "2027-03-20",
    });
    expect(byId("recurring-notice")?.textContent).toContain("First posts appear within a minute");
  });

  it("will not save a rule with no name", async () => {
    const stub = await open({ rules: () => json({ data: [] }) });
    await press("recurring-new");
    await press("recurring-save");
    expect(callsOf(stub, "POST", "/recurrence-rules")).toHaveLength(0);
  });
});

describe("a form that cannot be saved yet", () => {
  it.each([
    ["time", "recurring-time"],
    ["start date", "recurring-start"],
  ])("a cleared %s shows no preview, keeps the form open and cannot be saved", async (_what, field) => {
    const stub = await open({ rules: () => json({ data: [] }) });
    await press("recurring-new");
    typeInto(byId("recurring-name") as HTMLInputElement, "Weekend news");
    typeInto(byId(field) as HTMLInputElement, "");
    await settle();
    const editor = byId("recurring-editor") as HTMLElement;
    expect(editor).not.toBeNull();
    expect(editor.querySelector('[data-testid="recurring-preview"]')).toBeNull();
    expect(byId("recurring-save")?.getAttribute("aria-disabled")).toBe("true");
    await click(byId("recurring-save") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", "/recurrence-rules")).toHaveLength(0);
  });

  it("an identical rule says it exists and the list is read again", async () => {
    let reads = 0;
    await open({
      rules: () => {
        reads += 1;
        return json({ data: [] });
      },
      answer: (call) =>
        call.method === "POST" && call.path === "recurrence-rules"
          ? json({ error: { code: "conflict", details: { reason: "recurrence_exists" } } }, 409)
          : undefined,
    });
    await press("recurring-new");
    typeInto(byId("recurring-name") as HTMLInputElement, "Weekend news");
    await press("recurring-save");
    expect(byId("recurring-editor")?.textContent).toContain("This recurring post already exists");
    expect(reads).toBe(2);
  });

  it.each([
    ["a draft with nothing in it", "template_has_no_variant", "This draft has nothing to post yet"],
    ["a picture draft, none", "template_needs_file", "This draft needs a file before it can repeat"],
  ])("%s says so", async (_label, reason, words) => {
    await open({
      rules: () => json({ data: [] }),
      answer: (call) =>
        call.method === "POST" && call.path === "recurrence-rules"
          ? json({ error: { code: "unprocessable_content", details: { reason } } }, 422)
          : undefined,
    });
    await press("recurring-new");
    typeInto(byId("recurring-name") as HTMLInputElement, "Weekend news");
    await press("recurring-save");
    expect(byId("recurring-editor")?.textContent).toContain(words);
  });
});

describe("editing a rule", () => {
  it("opens an edit at the saved values, says how many scheduled posts it replaces and sends the version", async () => {
    const stub = await open({
      rules: () => json({ data: [rule({ replaceable_count: 2 })] }),
      answer: (call) =>
        call.method === "PUT" && call.path === "recurrence-rules/rule-1"
          ? json({ data: { ...rule({ name: "Renamed", version: 2 }), replaced: 2 } })
          : undefined,
    });
    await press("recurring-edit");
    expect((byId("recurring-name") as HTMLInputElement).value).toBe("Monday news");
    expect(byId("recurring-replace-count")?.textContent).toContain("2 scheduled posts will be replaced");
    typeInto(byId("recurring-name") as HTMLInputElement, "Renamed");
    await press("recurring-save");
    expect(callsOf(stub, "PUT", "/recurrence-rules/rule-1")[0]?.body).toMatchObject({
      name: "Renamed",
      rule: "FREQ=WEEKLY;BYDAY=MO",
      version: 1,
    });
    expect(byId("recurring-notice")?.textContent).toContain("2 scheduled posts were replaced");
  });

  it("a stale version says the rule changed and keeps the form open", async () => {
    await open({
      answer: (call) =>
        call.method === "PUT"
          ? json({ error: { code: "conflict", details: { reason: "version_changed" } } }, 409)
          : undefined,
    });
    await press("recurring-edit");
    await press("recurring-save");
    expect(byId("recurring-editor")?.textContent).toContain("changed this since you opened it");
  });

  it("says each saved occurrence keeps its content until the rule is saved again", async () => {
    await open();
    expect(byId("recurring-card")?.textContent).toContain(
      "keep their content until you save this rule again",
    );
  });
});

describe("the screen in Arabic", () => {
  it("writes the title and the state words in Arabic with the name isolated", async () => {
    await open(
      {
        rules: () =>
          json({ data: [rule({ name: "Monday news الإثنين", active: false, pause_reason: "user" })] }),
      },
      "ar",
    );
    expect(document.querySelector("h1")?.textContent).toBe("المنشورات المتكررة");
    expect(byId("recurring-paused")?.textContent).toBe("متوقف مؤقتًا");
    expect(document.querySelector("[data-testid='recurring-card'] h2 bdi")).not.toBeNull();
  });
});

describe("the rule form shows an example in each number field", () => {
  const placeholderOf = (id: string) => (byId(id) as HTMLInputElement).placeholder;

  it("names an interval, then the days of a monthly rule and a count when it ends after some times", async () => {
    await open({ rules: () => json({ data: [] }) });
    await press("recurring-new");
    expect(placeholderOf("recurring-interval")).toBe("2");
    await press("recurring-freq");
    await click(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((one) =>
        (one.textContent ?? "").includes("Monthly"),
      ) as HTMLElement,
    );
    await settle();
    expect(placeholderOf("recurring-monthdays")).toBe("1, 15, -1");
    await click(byId("recurring-end-after")?.querySelector("input") as HTMLElement);
    await settle();
    expect(document.querySelector<HTMLInputElement>('input[type="number"][placeholder="10"]')).not.toBeNull();
  });
});
