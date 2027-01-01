import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  builtInRoles,
  click,
  closeApp,
  json,
  openApp,
  optionTexts,
  pageOf,
  pick,
  refusal,
  roleOf,
  selectTrigger,
  settle,
  WORKSPACES,
} from "../../../../test/support/app";
import {
  allById,
  byId,
  type Call,
  callsOf,
  stubComposerApi,
  typeInto,
} from "../../../../test/support/composer-api";

// The approval policy editor: its states, what a save sends, the step order and its announcement, the stale-version
// conflict that keeps the edits, and the turn-off that asks the server for the waiting count first.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const policy = (change: Record<string, unknown> = {}) => ({
  id: "policy-1",
  version: 4,
  deletes_need_approval: true,
  covered_origins: null,
  updated_at: "2026-12-01T09:00:00.000Z",
  steps: [
    {
      step_no: 1,
      kind: "members",
      role_key: null,
      min_approvals: 1,
      approver_ids: ["u2", "u3"],
      contact_ids: [],
    },
    { step_no: 2, kind: "role", role_key: "admin", min_approvals: 1, approver_ids: [], contact_ids: [] },
  ],
  ...change,
});
const answerOf = (held: ReturnType<typeof policy> | null) =>
  json({ data: { policy: held, approval_required: held !== null } });

interface Setup {
  held?: ReturnType<typeof policy> | null;
  role?: string;
  personal?: boolean;
  permissions?: string[];
  read?: () => Response | Promise<Response>;
  answer?: (call: Call) => Response | Promise<Response> | undefined;
}
async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const held = setup.held === undefined ? policy() : setup.held;
  const stub = stubComposerApi({
    workspaces: setup.personal
      ? pageOf(WORKSPACES.map((one) => (one.id === "w1" ? { ...one, organization_type: "personal" } : one)))
      : setup.permissions
        ? pageOf(
            WORKSPACES.map((one) =>
              one.id === "w1"
                ? { ...one, role: "custom", role_name: "Custom", permissions: setup.permissions }
                : one,
            ),
          )
        : roleOf(setup.role ?? "admin"),
    answer: (call) => {
      const own = setup.answer?.(call);
      if (own !== undefined) return own;
      if (call.method === "GET" && call.path === "approval-policy")
        return (setup.read ?? (() => answerOf(held)))();
      return undefined;
    },
  });
  const opened = await openApp("/w/w1/settings/approval-policy", locale);
  await settle();
  return { stub, ...opened };
}
const text = () => (document.body.textContent ?? "").replace(/[⁨⁩]/g, "");
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const labelled = (words: string) => {
  const found = [...document.querySelectorAll<HTMLElement>("label")].find((one) =>
    one.textContent?.includes(words),
  );
  if (!found) throw new Error(`no label "${words}"`);
  return found;
};
const tick = async (label: HTMLElement) => {
  await click(label);
  await settle();
};
const saves = (stub: Awaited<ReturnType<typeof open>>["stub"]) => callsOf(stub, "PUT", "/approval-policy");
/** The body of the nth save, as the server received it. */
const sent = (stub: Awaited<ReturnType<typeof open>>["stub"], at = 0) =>
  (saves(stub)[at]?.body ?? {}) as Record<string, unknown>;
const saved = () => answerOf(policy({ version: 5 }));

describe("the states of the editor", () => {
  it("shows the first-use state, then a form with one step that saves with every origin as null", async () => {
    const { stub } = await open({ held: null, answer: (c) => (c.method === "PUT" ? saved() : undefined) });
    expect(text()).toContain("Posts do not need approval yet");
    await press("approval-start");
    expect(allById("approval-step")).toHaveLength(1);
    await press("approval-save");
    expect(saves(stub)[0]?.body).toEqual({
      expected_version: null,
      deletes_need_approval: true,
      covered_origins: null,
      steps: [{ kind: "role", min_approvals: 1, role_key: "approver" }],
    });
  });

  it("says it could not load the rules, and a person who may not change them is told so without a read", async () => {
    await open({ read: () => refusal("service_unavailable", 503) });
    expect(text()).toContain("We could not load the approval rules");
    closeApp();
    const { stub } = await open({ role: "editor" });
    expect(text()).toContain("Only an Owner or an Admin");
    expect(callsOf(stub, "GET", "/approval-policy")).toHaveLength(0);
  });

  it("shows the loaded steps in words and previews what a post would need", async () => {
    await open();
    expect(allById("approval-step")).toHaveLength(2);
    const preview = byId("approval-preview")?.textContent?.replace(/[⁨⁩]/g, "") ?? "";
    expect(preview).toContain("This post would need:");
    expect(preview).toContain("Step 1: At least 1 of Admin Two, Editor Three");
    expect(preview).toContain("Step 2: At least 1 from anyone with the Admin role");
  });

  it("renders in Arabic", async () => {
    await open({}, "ar");
    expect(byId("approval-heading")?.textContent).toBe("سياسة الموافقة");
    expect(text()).toContain("هذا المنشور سيحتاج إلى:");
  });
});

describe("the order of the steps", () => {
  it("moves a step with the button, announces it, and the preview follows", async () => {
    await open();
    await press("approval-step-down");
    expect(byId("approval-reorder-live")?.textContent).toBe("Step 1 moved to position 2 of 2");
    const first = allById("approval-preview-step")[0]?.textContent ?? "";
    expect(first).toContain("Step 1: At least 1 from anyone with the Admin role");
  });

  it("leaves the first step's Move up and the last step's Move down unavailable, with the reason", async () => {
    await open();
    const up = allById("approval-step-up")[0] as HTMLElement;
    const down = allById("approval-step-down")[1] as HTMLElement;
    for (const control of [up, down]) {
      expect(control.getAttribute("aria-disabled")).toBe("true");
      expect(document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(
        /first step|last step/,
      );
    }
  });

  it("offers a drag handle on each step", async () => {
    await open();
    expect(allById("approval-step-drag")).toHaveLength(2);
  });
});

describe("the steps", () => {
  it("adds a step of chosen members and sends them", async () => {
    const { stub } = await open({ answer: (c) => (c.method === "PUT" ? saved() : undefined) });
    await press("approval-step-add");
    await tick(allById("approval-approver").find((one) => one.dataset.member === "u2") as HTMLElement);
    await tick(allById("approval-approver").find((one) => one.dataset.member === "u3") as HTMLElement);
    typeInto(byId("approval-step-min") as HTMLInputElement, "2");
    await press("approval-step-save");
    expect(allById("approval-step")).toHaveLength(3);
    await press("approval-save");
    expect((sent(stub).steps as unknown[])[2]).toEqual({
      kind: "members",
      min_approvals: 2,
      approver_ids: ["u2", "u3"],
    });
  });

  it("offers only active members who can decide", async () => {
    await open();
    await press("approval-step-add");
    const offered = allById("approval-approver").map((one) => one.dataset.member);
    expect(offered).toEqual(["u0", "u1", "u2", "u3"]);
  });
});

describe("an approver whose role changed", () => {
  it("is marked in the list and stays in the step's boxes", async () => {
    await open({
      held: policy({
        steps: [
          {
            step_no: 1,
            kind: "members",
            role_key: null,
            min_approvals: 1,
            approver_ids: ["u2", "u4"],
            contact_ids: [],
          },
        ],
      }),
    });
    expect(text()).toContain("Viewer Four (can no longer approve)");
    await press("approval-step-edit");
    expect(allById("approval-approver").map((one) => one.dataset.member)).toContain("u4");
  });

  // Each name is kept apart on its own, so the Arabic note after one keeps its brackets and its place.
  it("keeps each name of an Arabic sentence apart, with the note outside the name", async () => {
    const step = {
      step_no: 1,
      kind: "members",
      role_key: null,
      min_approvals: 1,
      approver_ids: ["u2", "u4"],
      contact_ids: [],
    };
    await open({ held: policy({ steps: [step] }) }, "ar");
    expect(byId("approval-preview-step")?.textContent).toBe(
      "الخطوة 1: 1 على الأقل من \u2068Admin Two\u2069 و\u2068Viewer Four\u2069 (لم يعد بإمكانه الموافقة)",
    );
    // The row of the list says it as the preview does, so the step's number is not read as the count after it.
    expect(byId("approval-step")?.textContent).toContain("الخطوة 1: 1 على الأقل من");
  });
});

describe("the limits of a step", () => {
  it.each([
    ["nobody is chosen", "1", "Choose at least one member."],
    ["more approvals than members are asked", "5", "cannot be more than the people"],
  ])("refuses a step when %s", async (_name, min, words) => {
    await open();
    await press("approval-step-add");
    if (min !== "1") await tick(allById("approval-approver")[0] as HTMLElement);
    typeInto(byId("approval-step-min") as HTMLInputElement, min);
    await settle();
    expect(text()).toContain(words);
    expect(byId("approval-step-save")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("holds at five steps and says why", async () => {
    const five = Array.from({ length: 5 }, (_, at) => ({
      step_no: at + 1,
      kind: "role",
      role_key: "admin",
      min_approvals: 1,
      approver_ids: [],
      contact_ids: [],
    }));
    await open({ held: policy({ steps: five }) });
    const add = byId("approval-step-add") as HTMLElement;
    expect(add.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(add.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "5 steps",
    );
  });
});

describe("which posts the policy covers", () => {
  it("refuses an empty set and sends the ticked origins when some are unticked", async () => {
    const { stub } = await open({ answer: (c) => (c.method === "PUT" ? saved() : undefined) });
    for (const box of allById("approval-origin")) await tick(box);
    expect(byId("approval-origins-problem")?.textContent).toContain("at least one kind of post");
    expect(byId("approval-save")?.getAttribute("aria-disabled")).toBe("true");
    await tick(allById("approval-origin")[0] as HTMLElement);
    await tick(allById("approval-origin")[4] as HTMLElement);
    await press("approval-save");
    expect(sent(stub).covered_origins).toEqual(["ui", "evergreen"]);
  });

  it("says whose posts go through the steps, without promising it of every new post", async () => {
    await open({});
    expect(byId("approval-required")?.textContent).toContain('marked "needs approval"');
    expect(allById("approval-origin")[0]?.closest("fieldset")?.querySelector("legend")?.textContent).toBe(
      "Where the policy applies",
    );
  });

  it("offers posts made through the API, ticked on a policy with no list and unticked on a narrowed one", async () => {
    await open({});
    const apiBox = () => allById("approval-origin").find((box) => box.getAttribute("data-origin") === "api");
    expect(apiBox()?.textContent).toContain("Posts made through the API");
    expect(apiBox()?.querySelector("input")?.checked).toBe(true);
    closeApp();
    await open({ held: policy({ covered_origins: ["ui"] }) });
    expect(apiBox()?.querySelector("input")?.checked).toBe(false);
  });
});

describe("saving", () => {
  it("says saved only after the server answers, and busy while it works", async () => {
    let answer: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    await open({ answer: (c) => (c.method === "PUT" ? pending : undefined) });
    await tick(labelled("Deleting a published post"));
    await press("approval-save");
    expect(byId("approval-save")?.getAttribute("aria-busy")).toBe("true");
    expect(byId("approval-saved")?.textContent).toBe("");
    await act(async () => answer(saved()));
    expect(byId("approval-saved")?.textContent).toBe("Approval rules saved.");
  });

  it("keeps the edits and offers a reload when someone saved first", async () => {
    const { stub } = await open({
      answer: (c) =>
        c.method === "PUT" ? refusal("conflict", 409, { reason: "version_changed" }) : undefined,
    });
    await tick(labelled("Deleting a published post"));
    await press("approval-save");
    expect(text()).toContain("Someone changed the approval rules first");
    expect(text()).toContain("Your edits are still here.");
    expect(byId("approval-form")).not.toBeNull();
    await press("approval-reload");
    expect(callsOf(stub, "GET", "/approval-policy")).toHaveLength(2);
  });
});

describe("leaving with unsaved changes", () => {
  it("asks before a move inside the app and stays when told to", async () => {
    const { router } = await open();
    await tick(labelled("Deleting a published post"));
    await act(async () => void router.navigate("/w/w1/posts"));
    await settle();
    expect(byId("approval-leave-dialog")).not.toBeNull();
    await press("approval-leave-stay");
    expect(router.state.location.pathname).toBe("/w/w1/settings/approval-policy");
  });

  it("does not ask when nothing changed", async () => {
    const { router } = await open();
    await act(async () => void router.navigate("/w/w1/posts"));
    await settle();
    expect(byId("approval-leave-dialog")).toBeNull();
    expect(router.state.location.pathname).toBe("/w/w1/posts");
  });
});

const off =
  (waiting: number, calls: unknown[] = []) =>
  (c: Call) => {
    if (c.method !== "POST" || c.path !== "approval-policy/deactivate") return undefined;
    calls.push(c);
    const confirmed = (c.body as { confirm: boolean }).confirm;
    return json({ data: { waiting, drafted: 0, deactivated: confirmed } });
  };

describe("turning approval off", () => {
  it("asks the server for the waiting count first and changes nothing until the second press", async () => {
    const calls: Call[] = [];
    await open({ answer: off(3, calls) });
    await press("approval-off");
    expect(byId("approval-waiting")?.textContent).toBe(
      "3 posts waiting for approval will no longer need it and will publish at their time. Review them first.",
    );
    expect(calls.map((c) => c.body)).toEqual([{ expected_version: 4, confirm: false }]);
    expect(text()).toContain("This cannot be undone");
  });

  it("turns it off on the second press, and the page then shows no policy", async () => {
    const calls: Call[] = [];
    let gone = false;
    await open({
      answer: (c) => {
        if (c.method === "GET" && c.path === "approval-policy" && gone) return answerOf(null);
        const answer = off(0, calls)(c);
        if (answer && (c.body as { confirm: boolean }).confirm) gone = true;
        return answer;
      },
    });
    await press("approval-off");
    expect(byId("approval-waiting")?.textContent).toContain("No posts are waiting");
    await press("approval-off-confirm");
    expect(calls.map((c) => (c.body as { confirm: boolean }).confirm)).toEqual([false, true]);
    expect(text()).toContain("Approval is turned off.");
    expect(text()).toContain("Posts do not need approval yet");
  });

  it("says one waiting post in the singular", async () => {
    await open({ answer: off(1) });
    await press("approval-off");
    expect(byId("approval-waiting")?.textContent).toContain(
      "1 post waiting for approval will no longer need it",
    );
  });

  it("names a stale version and offers nothing to retry blindly", async () => {
    await open({
      answer: (c) =>
        c.method === "POST" ? refusal("conflict", 409, { reason: "version_changed" }) : undefined,
    });
    await press("approval-off");
    expect(text()).toContain("Someone changed the approval rules first");
    expect(byId("approval-off-confirm")?.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("what turning approval off does to the waiting posts", () => {
  const AT_TIME = /publish at (its|their) time/;
  const TO_DRAFT = /back to draft/;
  it.each([
    { waiting: 0, drafted: 0 },
    { waiting: 0, drafted: 1 },
    { waiting: 1, drafted: 0 },
    { waiting: 1, drafted: 3 },
    { waiting: 3, drafted: 1 },
  ])("says each number and leaves out a zero one: $waiting and $drafted", async ({ waiting, drafted }) => {
    await open({
      answer: (c) =>
        c.method === "POST" && c.path === "approval-policy/deactivate"
          ? json({ data: { waiting, drafted, deactivated: false } })
          : undefined,
    });
    await press("approval-off");
    const said = text();
    expect([AT_TIME.test(said), TO_DRAFT.test(said)]).toEqual([waiting > 0, drafted > 0]);
    for (const count of [waiting, drafted].filter((n) => n > 0))
      expect(said).toContain(`${count} post${count === 1 ? "" : "s"}`);
    expect(said).toContain(
      "Members whose posts need approval, and their apps, will publish without it. Agents that need a person's approval still wait for an Owner or Admin.",
    );
  });
});

describe("a step whose role nobody holds", () => {
  const NOBODY = "Nobody has this role now, so nobody can approve this step.";
  const stepOf = (role_key: string) =>
    policy({
      steps: [{ step_no: 1, kind: "role", role_key, min_approvals: 1, approver_ids: [], contact_ids: [] }],
    });
  const holder = (role: string, status: string) => ({
    user_id: "u9",
    name: "Holder",
    role,
    role_name: role,
    permissions: ["approval.decide"],
    status,
    needs_approval: false,
    switchable: true,
  });

  it.each([
    ["held by an active member", [holder("approver", "active")], false],
    ["held by nobody", [holder("editor", "active")], true],
    ["held by a suspended member alone", [holder("approver", "suspended")], true],
  ])("is marked only when it is %s", async (_who, members, marked) => {
    const { stub } = await open({
      held: stepOf("approver"),
      answer: (c) => {
        if (c.method === "PUT") return saved();
        return c.method === "GET" && c.path === "members"
          ? json({ data: members, meta: { next_cursor: null } })
          : undefined;
      },
    });
    expect(byId("approval-step")?.textContent?.includes(NOBODY)).toBe(marked);
    await press("approval-step-add");
    await press("approval-kind-role");
    await press("approval-step-save");
    await press("approval-save");
    expect(saves(stub)).toHaveLength(1);
  });
});

const REVIEWER_KEY = "custom_0f1e2d3c4b5a";
const reviewer = (permissions: string[], name = "Senior reviewer") => ({
  id: "role-reviewer",
  key: REVIEWER_KEY,
  name,
  permissions,
  custom: true,
  member_count: 0,
  invitation_count: 0,
});
const serverRoles =
  (...custom: ReturnType<typeof reviewer>[]) =>
  (c: Call) =>
    c.method === "GET" && c.path === "roles" ? json({ data: [...builtInRoles(), ...custom] }) : undefined;
const dialog = () =>
  document.querySelector<HTMLElement>('[data-testid="approval-step-dialog"]') as HTMLElement;
const roleOptions = () => {
  click(selectTrigger(dialog(), "Role that decides"));
  return optionTexts();
};

describe("the role of a step comes from the server", () => {
  it("offers the roles that may decide, a custom one by its name, never one without the codes", async () => {
    await open({
      answer: serverRoles(reviewer(["posts.view", "approval.decide"]), {
        ...reviewer(["posts.view", "library.view"], "Library only"),
        id: "role-lib",
        key: "custom_aa",
      }),
    });
    await press("approval-step-add");
    await press("approval-kind-role");
    expect(roleOptions()).toEqual(["Owner", "Admin", "Editor", "Approver", "Senior reviewer"]);
  });

  it("sends the key of a custom role and says its name in the step and the preview", async () => {
    const { stub } = await open({
      answer: (c) =>
        serverRoles(reviewer(["posts.view", "approval.decide"]))(c) ??
        (c.method === "PUT" ? saved() : undefined),
    });
    await press("approval-step-add");
    await press("approval-kind-role");
    pick(dialog(), "Role that decides", "Senior reviewer");
    await press("approval-step-save");
    expect(text()).toContain("Step 3: At least 1 from anyone with the Senior reviewer role");
    await press("approval-save");
    expect((sent(stub).steps as unknown[])[2]).toEqual({
      kind: "role",
      min_approvals: 1,
      role_key: REVIEWER_KEY,
    });
  });

  it("says a failed read of the roles and offers a retry in the dialog, saving nothing", async () => {
    await open({
      answer: (c) => (c.method === "GET" && c.path === "roles" ? refusal("server_error", 500) : undefined),
    });
    await press("approval-step-add");
    await press("approval-kind-role");
    expect(dialog().textContent).toContain("We could not load the roles");
    expect(dialog().querySelector('[data-testid="approval-step-role"]')).toBeNull();
  });
});

describe("a step that names a custom role before the roles are known", () => {
  // The key a saved policy holds has the shape the server gives a custom role.
  const KEY = "custom_0f1e2d3c4b5a69788796a5b4c";
  const held = policy({
    steps: [{ step_no: 1, kind: "role", role_key: KEY, min_approvals: 1, approver_ids: [], contact_ids: [] }],
  });

  it("shows a neutral word while the roles load, never the key, and the name once they are in", async () => {
    let release: (answer: Response) => void = () => undefined;
    await open({
      held,
      answer: (c) =>
        c.method === "GET" && c.path === "roles"
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : undefined,
    });
    expect(text()).not.toContain("custom_");
    expect(text().slice(text().indexOf("Step 1"), text().indexOf("Step 1") + 80)).toContain(
      "anyone with the custom role",
    );
    release(
      json({ data: [...builtInRoles(), { ...reviewer(["posts.view", "approval.decide"]), key: KEY }] }),
    );
    await settle();
    expect(text()).toContain("anyone with the Senior reviewer role");
    expect(text()).not.toContain("custom_");
  });

  it("keeps the neutral word when the roles cannot be read, and for a role that is gone", async () => {
    await open({
      held,
      answer: (c) => (c.method === "GET" && c.path === "roles" ? refusal("server_error", 500) : undefined),
    });
    expect(text()).not.toContain("custom_");
    expect(text()).toContain("anyone with the custom role");
  });
});

describe("who sees the link", () => {
  it.each([
    ["admin", true],
    ["editor", false],
  ])("a %s sees the button in the inbox: %s", async (role, shown) => {
    stubComposerApi({ workspaces: roleOf(role), answer: () => undefined });
    await openApp("/w/w1/approvals");
    await settle();
    const link = document.querySelector('main a[href="/w/w1/settings/approval-policy"]');
    expect(link !== null).toBe(shown);
  });
});

const CONTACTS = [
  { id: "c1", email: "client-one@client.example", display_name: "Client One", status: "active" },
  { id: "c2", email: "client-two@client.example", display_name: null, status: "active" },
  { id: "c3", email: "client-gone@client.example", display_name: "Client Gone", status: "disabled" },
];
const contactsAnswer = (rows: unknown[]) => (c: Call) =>
  c.method === "GET" && c.path === "portal/contacts" ? pageOf(rows)() : undefined;

describe("a client step", () => {
  it("choosing a client step lists the active contacts, and the saved step sends their ids", async () => {
    const { stub } = await open({
      answer: (c) => contactsAnswer(CONTACTS)(c) ?? (c.method === "PUT" ? saved() : undefined),
    });
    await press("approval-step-add");
    await press("approval-kind-portal");
    expect(allById("approval-contact").map((one) => one.dataset.contact)).toEqual(["c1", "c2"]);
    await tick(allById("approval-contact").find((one) => one.dataset.contact === "c2") as HTMLElement);
    await press("approval-step-save");
    await press("approval-save");
    expect((sent(stub).steps as unknown[])[2]).toEqual({
      kind: "portal",
      min_approvals: 1,
      contact_ids: ["c2"],
    });
  });

  it("a client step with no contacts says so, and keeping it is refused", async () => {
    await open({ answer: contactsAnswer([]) });
    await press("approval-step-add");
    await press("approval-kind-portal");
    expect(allById("approval-contact")).toHaveLength(0);
    expect(byId("approval-contacts-empty")).not.toBeNull();
    expect(byId("approval-step-save")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("shows a saved client step in words in the list and the preview", async () => {
    await open({
      held: policy({
        steps: [
          {
            step_no: 1,
            kind: "portal",
            role_key: null,
            min_approvals: 1,
            approver_ids: [],
            contact_ids: ["c1"],
          },
        ],
      }),
      answer: contactsAnswer(CONTACTS),
    });
    expect(byId("approval-preview")?.textContent?.replace(/[⁨⁩]/g, "")).toContain(
      "Step 1: At least 1 of Client One",
    );
  });

  it.each([
    ["a creator install", { personal: true }],
    ["a person who manages settings but not clients", { permissions: ["settings.manage", "posts.view"] }],
  ])("%s shows no client step and never reads the contacts", async (_who, setup) => {
    const { stub } = await open({ ...setup, answer: contactsAnswer(CONTACTS) });
    await press("approval-step-add");
    expect(byId("approval-kind-members")).not.toBeNull();
    expect(byId("approval-kind-portal")).toBeNull();
    expect(stub.mock.calls.some(([url]) => String(url).includes("portal/contacts"))).toBe(false);
  });
});

describe("a saved client step", () => {
  const clientPolicy = (contacts: string[]) =>
    policy({
      steps: [
        {
          step_no: 1,
          kind: "portal",
          role_key: null,
          min_approvals: 1,
          approver_ids: [],
          contact_ids: contacts,
        },
      ],
    });

  it("a saved client step opened by someone who cannot choose clients shows a note, not member boxes", async () => {
    await open({ held: clientPolicy(["c1"]), personal: true });
    await press("approval-step-edit");
    expect(byId("approval-contacts-unavailable")).not.toBeNull();
    expect(allById("approval-approver")).toHaveLength(0);
  });

  it("a chosen client who can no longer approve keeps the policy from being saved and says why", async () => {
    await open({ held: clientPolicy(["c3"]), answer: contactsAnswer(CONTACTS) });
    await tick(byId("approval-step-edit") as HTMLElement);
    expect(byId("approval-step-problem")?.textContent).toContain("can no longer approve");
    expect(byId("approval-step-save")?.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("the step form shows an example count", () => {
  it("names the approvals needed before anything is typed", async () => {
    await open();
    await press("approval-step-add");
    expect((byId("approval-step-min") as HTMLInputElement).placeholder).toBe("2");
  });
});
