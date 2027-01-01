import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Api,
  builtInRoles,
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  membersFor,
  needsPassword,
  openMembers,
  optionTexts,
  pageOf,
  pagesOf,
  pick,
  refusal,
  roleOf,
  rowOf,
  selectTrigger,
  settle,
  stepUpField,
  type,
  WORKSPACES,
} from "../../test/support/app";

afterEach(() => {
  vi.restoreAllMocks();
  closeApp();
});

const confirm = (label: string) => click(byText(document.body, '[role="dialog"] button', label));
const remove = async (host: HTMLElement, name: string) => {
  click(byText(rowOf(host, name), "button", "Remove"));
  await settle();
};
const hasSelect = (row: HTMLElement) => row.querySelector('button[aria-haspopup="listbox"]') !== null;
const hasRemove = (row: HTMLElement) =>
  [...row.querySelectorAll("button")].some((b) => b.textContent === "Remove");

const sensitive: Array<[string, (host: HTMLElement) => Promise<void>, keyof Api, string]> = [
  [
    "a role change",
    async (host) => {
      pick(rowOf(host, "Editor Three"), "Role", "Viewer");
      await settle();
    },
    "changeRole",
    "PATCH",
  ],
  [
    "a removal",
    async (host) => {
      await remove(host, "Editor Three");
      confirm("Remove");
      await settle();
    },
    "removeMember",
    "DELETE",
  ],
];

const switchable = (needs: boolean) => () =>
  pageOf(
    membersFor("admin").map((row) => ({
      ...row,
      switchable: row.user_id === "u3",
      needs_approval: needs && row.user_id === "u3",
    })),
  )();
const switchOf = (host: HTMLElement, name: string) =>
  rowOf(host, name).querySelector('input[role="switch"]') as HTMLInputElement | null;

describe("the needs-approval switch", () => {
  it("is offered only on the rows the server says the viewer may change, with what it does", async () => {
    const { host } = await openMembers("admin", { members: switchable(false) });
    await settle();
    expect(switchOf(host, "Editor Three")?.checked).toBe(false);
    expect(switchOf(host, "Admin Two")).toBeNull();
    expect(host.textContent).toMatch(/their posts, and posts from apps.*Approved posts are not affected\./);
    expect(host.querySelector('[data-testid="member-approval-nopolicy"]')).toBeNull();
  });

  it("is absent, with its column and note, when the viewer may change no one", async () => {
    const { host, stub } = await openMembers("admin");
    expect(host.querySelector('input[role="switch"]')).toBeNull();
    expect(host.querySelector("table")?.querySelectorAll("th")).toHaveLength(4);
    expect(host.textContent).not.toContain("posts from apps they connect");
    expect(callsTo(stub, "GET", "/approval-policy")).toHaveLength(0);
  });

  it("says it has no effect while no policy is active", async () => {
    const { host } = await openMembers("admin", {
      members: switchable(false),
      approvalPolicy: () => json({ data: { policy: null, approval_required: false } }),
    });
    await settle();
    expect(host.querySelector('[data-testid="member-approval-nopolicy"]')?.textContent).toContain(
      "no effect yet",
    );
  });

  it("moves only after the server answers, busy meanwhile, and shows what the server then lists", async () => {
    let release: (answer: Response) => void = () => undefined;
    let saved = false;
    const { host, stub } = await openMembers("admin", {
      members: () => switchable(saved)(),
      setNeedsApproval: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    click(switchOf(host, "Editor Three") as HTMLElement);
    await settle();
    expect(switchOf(host, "Editor Three")?.getAttribute("aria-busy")).toBe("true");
    expect(switchOf(host, "Editor Three")?.checked).toBe(false);
    saved = true;
    release(json({ data: { user_id: "u3", needs_approval: true } }));
    await settle();
    expect(switchOf(host, "Editor Three")?.checked).toBe(true);
    expect(callsTo(stub, "PUT", "/members/u3/needs-approval")).toHaveLength(1);
  });

  it("shows a refusal and leaves the switch where it was", async () => {
    const { host } = await openMembers("admin", {
      members: switchable(false),
      setNeedsApproval: () => refusal("forbidden", 403),
    });
    click(switchOf(host, "Editor Three") as HTMLElement);
    await settle();
    expect(rowOf(host, "Editor Three").querySelector('[role="alert"]')).not.toBeNull();
    expect(switchOf(host, "Editor Three")?.checked).toBe(false);
  });
});

describe("the switch without a connection", () => {
  it("is unavailable, says why once for every row and sends nothing", async () => {
    const { host, stub } = await openMembers("admin", {
      members: () => pageOf(membersFor("admin").map((row) => ({ ...row, switchable: true })))(),
    });
    await settle();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => window.dispatchEvent(new Event("offline")));
    const why = "You are offline. This needs the server.";
    const said = [...host.querySelectorAll("p")].filter((line) => line.textContent === why);
    expect(said).toHaveLength(1);
    const switches = [...host.querySelectorAll<HTMLInputElement>('input[role="switch"]')];
    expect(switches.length).toBeGreaterThan(1);
    for (const one of switches) {
      expect(one.getAttribute("aria-disabled")).toBe("true");
      expect(one.getAttribute("aria-describedby")?.split(" ")).toContain(said[0]?.id);
    }
    const control = switchOf(host, "Editor Three") as HTMLInputElement;
    click(control);
    await settle();
    expect(callsTo(stub, "PUT", "/needs-approval")).toHaveLength(0);
  });
});

describe("the switch and its note", () => {
  it("shows the table only together with what the policy says", async () => {
    let release: (answer: Response) => void = () => undefined;
    const { host } = await openMembers("admin", {
      members: switchable(false),
      approvalPolicy: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    await settle();
    const members = 'table[aria-label="Members"]';
    expect(host.querySelector(members)).toBeNull();
    release(json({ data: { policy: null, approval_required: false } }));
    await settle();
    expect(host.querySelector('[data-testid="member-approval-nopolicy"]')).not.toBeNull();
    expect(host.querySelector(members)).not.toBeNull();
  });

  it("still shows the table when the policy cannot be read", async () => {
    const { host } = await openMembers("admin", {
      members: switchable(false),
      approvalPolicy: () => refusal("service_unavailable", 503),
    });
    await settle();
    expect(switchOf(host, "Editor Three")).not.toBeNull();
    expect(host.querySelector('[data-testid="member-approval-nopolicy"]')).toBeNull();
  });

  it("shows a short label and keeps the whole one, with the name, for screen readers", async () => {
    const { host } = await openMembers("admin", { members: switchable(false) });
    await settle();
    const cell = rowOf(host, "Editor Three").querySelector('[data-testid="member-approval"]');
    expect(cell?.querySelector("[aria-hidden='true']")?.textContent).toBe("Needs approval");
    expect(cell?.querySelector(".sr-only")?.textContent).toBe(
      "Needs approval for this member's posts Editor Three",
    );
  });

  it.each(["en", "ar"] as const)("in %s, the whole label contains the words shown", async (locale) => {
    const { host } = await openMembers("admin", { members: switchable(false) }, locale);
    await settle();
    const cell = rowOf(host, "Editor Three").querySelector('[data-testid="member-approval"]');
    const shown = cell?.querySelector("[aria-hidden='true']")?.textContent ?? "";
    expect(shown).not.toBe("");
    expect(cell?.querySelector(".sr-only")?.textContent).toContain(shown);
  });
});

describe("the members page", () => {
  it("lists the members with their role and status, the pending invitations and the note on organization admins", async () => {
    const { stub, host } = await openMembers("admin");
    const table = host.querySelector("table")?.textContent ?? "";
    for (const name of ["Owner Zero", "Person Sample", "Admin Two", "Editor Three", "Viewer Four"])
      expect(table).toContain(name);
    expect(rowOf(host, "Suspended Five").textContent).toMatch(/suspended/i);
    expect(host.textContent).toContain("pending@example.test");
    expect(host.textContent).toMatch(/without being listed/i);
    expect([callsTo(stub, "GET", "/members").length, callsTo(stub, "GET", "/invitations").length]).toEqual([
      1, 1,
    ]);
    for (const part of ["/members", "/invitations"])
      expect(callsTo(stub, "GET", part)[0]?.[0]).toContain("limit=100");
  });

  it("no pending invitation shows the empty state, and a failed read shows the error panel with Retry in the frame", async () => {
    const empty = await openMembers("admin", { invitations: pageOf([]) });
    expect(empty.host.textContent).toMatch(/no pending invitations/i);
    closeApp();
    const failed = await openMembers("admin", { members: () => refusal("service_unavailable", 503) });
    expect(failed.host.querySelector('main [role="alert"]')).not.toBeNull();
    expect(failed.host.querySelector("nav")).not.toBeNull();
  });

  it.each(["editor", "approver", "viewer"])(
    "a %s sees the page unavailable, no list call, and can leave",
    async (role) => {
      const { stub, host } = await openMembers(role);
      expect(host.textContent).toMatch(/need the admin role/i);
      expect(callsTo(stub, "GET", "/members")).toHaveLength(0);
      expect(callsTo(stub, "GET", "/invitations")).toHaveLength(0);
      expect(byText(host, "button", "Leave workspace")).toBeDefined();
    },
  );

  it.each([
    ["owner", "Person Sample", false, false],
    ["owner", "Admin Two", true, true],
    ["owner", "Suspended Five", false, true],
    ["admin", "Owner Zero", false, false],
    ["admin", "Person Sample", false, false],
    ["admin", "Admin Two", false, false],
    ["admin", "Editor Three", true, true],
  ])(
    "as %s the row of %s has a role control: %s, a Remove button: %s",
    async (caller, name, role, removable) => {
      const { host } = await openMembers(caller);
      const row = rowOf(host, name);
      expect([hasSelect(row), hasRemove(row)]).toEqual([role, removable]);
    },
  );
});

describe("a list longer than one page", () => {
  it("shows every member and invitation", async () => {
    const people = Array.from({ length: 120 }, (_, n) => ({
      user_id: `p${n}`,
      name: `Paged Person ${n}`,
      image: null,
      // Peers of the admin viewing: plain rows, so the test weighs the paging and not 120 role menus.
      role: "admin",
      status: "active",
    }));
    const invited = Array.from({ length: 120 }, (_, n) => ({
      id: `inv${n}`,
      email: `paged${n}@example.test`,
      role_key: "viewer",
      expires_at: "2099-11-21T10:00:00.000Z",
    }));
    const [self, ...others] = membersFor("admin");
    const { host } = await openMembers("admin", {
      members: pagesOf([self, ...people.slice(0, 99)], [...people.slice(99), ...others]),
      invitations: pagesOf(invited.slice(0, 100), invited.slice(100)),
    });
    expect(host.textContent).toContain("Paged Person 119");
    expect(host.textContent).toContain("paged119@example.test");
  });
});

describe("the Owner row", () => {
  it("says a workspace needs one Owner", async () => {
    const { host } = await openMembers("admin");
    expect(rowOf(host, "Owner Zero").textContent).toMatch(/needs one owner/i);
  });
});

describe("making another member the Owner", () => {
  const offered = (host: HTMLElement, name: string) =>
    [...rowOf(host, name).querySelectorAll("button")].some((b) => b.textContent === "Make Owner");
  const start = async (host: HTMLElement) => {
    click(byText(rowOf(host, "Editor Three"), "button", "Make Owner"));
    await settle();
  };

  it.each([
    ["the stored Owner, for an active member", "owner", "Editor Three", true],
    ["the stored Owner, for a suspended member", "owner", "Suspended Five", false],
    ["the stored Owner, for themself", "owner", "Person Sample", false],
    ["an Admin, stored or through the organization", "admin", "Editor Three", false],
  ])("%s", async (_name, caller, target, shown) => {
    const { host } = await openMembers(caller);
    expect(offered(host, target)).toBe(shown);
  });

  it("says the caller becomes an Admin, asks the password, then reads the shell and the list again", async () => {
    const { stub, host } = await openMembers(
      "owner",
      needsPassword("changeRole", () => json({ data: { user_id: "u3", role: "owner" } })),
    );
    await start(host);
    expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(
      /you become an admin.*only the new owner/i,
    );
    const shellReads = callsTo(stub, "GET", "/api/v1/workspaces?").length;
    const listReads = callsTo(stub, "GET", "/members?").length;
    confirm("Make Owner");
    await settle();
    await confirmPassword();
    await settle();
    const sent = callsTo(stub, "PATCH", "/members/u3").map(([, init]) => JSON.parse(String(init?.body)));
    expect(sent).toEqual([{ role_key: "owner" }, { role_key: "owner" }]);
    expect(callsTo(stub, "GET", "/api/v1/workspaces?").length).toBeGreaterThan(shellReads);
    expect(callsTo(stub, "GET", "/members?").length).toBeGreaterThan(listReads);
  });

  it.each([
    ["a refusal of the caller's rank", refusal("forbidden", 403), /cannot make that change/i],
    [
      "a member who already is the Owner",
      refusal("conflict", 409, { reason: "already_owner" }),
      /already the owner/i,
    ],
  ])("%s has its own words", async (_name, answer, words) => {
    const { host } = await openMembers("owner", { changeRole: () => answer.clone() });
    await start(host);
    confirm("Make Owner");
    await settle();
    expect(document.body.textContent).toMatch(words);
  });
});

describe("changing a role", () => {
  it.each(["owner", "admin"])(
    "as %s the role list offers Admin to Viewer and never Owner",
    async (caller) => {
      const { host } = await openMembers(caller);
      click(selectTrigger(rowOf(host, "Editor Three"), "Role"));
      expect(optionTexts()).toEqual(["Admin", "Editor", "Approver", "Viewer"]);
    },
  );

  it("sends the new role for that member and shows no dialog when the check is fresh", async () => {
    const { stub, host } = await openMembers("admin");
    pick(rowOf(host, "Editor Three"), "Role", "Viewer");
    await settle();
    const [call] = callsTo(stub, "PATCH", "/members/u3");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ role_key: "viewer" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each(sensitive)("a refused rank on %s reads every list again", async (_name, act, key) => {
    const { stub, host } = await openMembers("admin", { [key]: () => refusal("forbidden", 403) });
    await act(host);
    expect(document.body.querySelector('[role="alert"]')).not.toBeNull();
    expect(callsTo(stub, "GET", "/api/v1/workspaces?").length).toBeGreaterThan(1);
    expect([callsTo(stub, "GET", "/members").length, callsTo(stub, "GET", "/invitations").length]).toEqual([
      2, 2,
    ]);
  });

  it("a role list is unavailable while its change runs, and the replay sends the confirmed role", async () => {
    let verified = false;
    const { stub, host } = await openMembers("admin", {
      changeRole: () => (verified ? json({ data: null }) : refusal("step_up_required", 403)),
      verifyPassword: () => {
        verified = true;
        return json({ status: true });
      },
    });
    const row = rowOf(host, "Editor Three");
    pick(row, "Role", "Viewer");
    await settle();
    const trigger = selectTrigger(row, "Role");
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    click(trigger);
    expect(optionTexts()).toEqual([]);
    type(await stepUpField(), "correct horse battery 7");
    confirm("Confirm");
    await settle();
    const bodies = callsTo(stub, "PATCH", "/members/u3").map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies).toEqual([{ role_key: "viewer" }, { role_key: "viewer" }]);
  });
});

describe("changing a role waits for the roles", () => {
  it("while the roles load, a role control is unavailable, says why and sends nothing", async () => {
    const { stub, host } = await openMembers("admin", {
      roles: () => new Promise<Response>(() => undefined),
    });
    const row = rowOf(host, "Editor Three");
    expect(selectTrigger(row, "Role").getAttribute("aria-disabled")).toBe("true");
    expect(row.textContent).toMatch(/loading roles/i);
    click(selectTrigger(row, "Role"));
    expect(optionTexts()).toEqual([]);
    expect(callsTo(stub, "PATCH", "/members/u3")).toHaveLength(0);
  });

  it("a failed read shows the error panel with Retry, keeps the controls unavailable, and Retry frees them", async () => {
    let fail = true;
    const { stub, host } = await openMembers("admin", {
      roles: () => (fail ? refusal("service_unavailable", 503) : json({ data: builtInRoles() })),
    });
    expect(host.querySelector('main [role="alert"]')).not.toBeNull();
    const row = rowOf(host, "Editor Three");
    expect(selectTrigger(row, "Role").getAttribute("aria-disabled")).toBe("true");
    fail = false;
    click(byText(host, "main button", "Retry"));
    await settle();
    expect(callsTo(stub, "GET", "/roles")).toHaveLength(2);
    expect(host.querySelector('main [role="alert"]')).toBeNull();
    expect(selectTrigger(rowOf(host, "Editor Three"), "Role").getAttribute("aria-disabled")).not.toBe("true");
  });
});

describe("the password check on a sensitive change", () => {
  it.each(sensitive)("%s asks for the password once and replays once", async (_name, act, key, method) => {
    let verified = false;
    const answer = () => (verified ? json({ data: null }) : refusal("step_up_required", 403));
    const { stub, host } = await openMembers("admin", {
      [key]: answer,
      verifyPassword: () => {
        verified = true;
        return json({ status: true });
      },
    });
    await act(host);
    type(await stepUpField(), "correct horse battery 7");
    confirm("Confirm");
    await settle();
    expect(callsTo(stub, method, "/members/u3")).toHaveLength(2);
    expect(callsTo(stub, "POST", "/api/auth/verify-password")).toHaveLength(1);
  });

  it.each(sensitive)(
    "%s with the check cancelled changes nothing and says so",
    async (_name, act, key, method) => {
      const { stub, host } = await openMembers("admin", { [key]: () => refusal("step_up_required", 403) });
      await act(host);
      await stepUpField();
      click(byText(document.body, '[role="dialog"] button', "Cancel"));
      await settle();
      expect(callsTo(stub, method, "/members/u3")).toHaveLength(1);
      expect(callsTo(stub, "POST", "/api/auth/verify-password")).toHaveLength(0);
      expect(host.textContent).toContain(
        "Nothing was changed. Do it again and enter your password or sign-in code.",
      );
      expect(rowOf(host, "Editor Three")).toBeDefined();
    },
  );
});

describe("removing a member with no password to confirm with", () => {
  it("keeps the dialog open and says a password is needed", async () => {
    const { host } = await openMembers("admin", {
      removeMember: () => refusal("step_up_required", 403, { method: "none" }),
    });
    await remove(host, "Editor Three");
    confirm("Remove");
    await settle();
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent).toContain(
      "This needs a password to confirm",
    );
  });
});

describe("removing a member", () => {
  it("names the member and sends nothing until confirmed, then reads the lists, keeps the table and closes", async () => {
    let reads = 0;
    const list = pageOf(membersFor("admin"));
    const { stub, host } = await openMembers("admin", {
      members: () => (++reads === 1 ? list() : new Promise<Response>(() => undefined)),
    });
    await remove(host, "Editor Three");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Editor Three");
    expect(callsTo(stub, "DELETE", "/members/u3")).toHaveLength(0);
    confirm("Remove");
    await settle();
    expect(callsTo(stub, "DELETE", "/members/u3")).toHaveLength(1);
    expect(callsTo(stub, "GET", "/members")).toHaveLength(2);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(rowOf(host, "Viewer Four")).toBeDefined();
    expect(document.activeElement).toBe(host.querySelector("h1"));
  });

  it.each([
    ["last_owner", /one owner/i],
    ["already_owner", /already the owner/i],
    ["use_leave", /leave workspace/i],
  ])("the refusal %s has its own words inside the dialog", async (reason, words) => {
    const { host } = await openMembers("admin", { removeMember: () => refusal("conflict", 409, { reason }) });
    await remove(host, "Editor Three");
    confirm("Remove");
    await settle();
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toMatch(words);
  });

  it("a refused removal keeps the dialog's choice open with the error panel", async () => {
    const { host } = await openMembers("admin", { removeMember: () => refusal("service_unavailable", 503) });
    await remove(host, "Editor Three");
    confirm("Remove");
    await settle();
    expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
  });
});

describe("leaving a workspace, when the new list of workspaces is slow to answer", () => {
  it("still lands in another workspace", async () => {
    let left = false;
    const before = roleOf("admin");
    const after = pageOf(WORKSPACES.slice(1));
    const { host, router } = await openMembers("admin", {
      workspaces: () =>
        left ? new Promise<Response>((done) => setTimeout(() => done(after()), 50)) : before(),
      leave: () => {
        left = true;
        return json({ data: null });
      },
    });
    click(byText(host, "button", "Leave workspace"));
    await settle();
    confirm("Leave");
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/w/w2"));
    expect(document.body.textContent).not.toContain("Acme One");
  });
});

describe("leaving a workspace", () => {
  it.each([["admin"], ["viewer"]])("a %s confirms, leaves and lands in another workspace", async (role) => {
    let left = false;
    const before = roleOf(role);
    const after = pageOf(WORKSPACES.slice(1));
    const { stub, host, router } = await openMembers(role, {
      workspaces: () => (left ? after() : before()),
      leave: () => {
        left = true;
        return json({ data: null });
      },
    });
    click(byText(host, "button", "Leave workspace"));
    await settle();
    expect(callsTo(stub, "POST", "/members/me/leave")).toHaveLength(0);
    confirm("Leave");
    await settle();
    expect(callsTo(stub, "POST", "/members/me/leave")).toHaveLength(1);
    expect(router.state.location.pathname).toBe("/w/w2");
    expect(document.body.textContent).not.toContain("Acme One");
  });

  it("the Owner, and an organization admin with no stored row, are offered no Leave", async () => {
    const owner = await openMembers("owner");
    expect(() => byText(owner.host, "button", "Leave workspace")).toThrow();
    closeApp();
    const implicit = await openMembers("admin", {
      members: pageOf(membersFor("admin").filter((m) => m.user_id !== "u1")),
    });
    expect(() => byText(implicit.host, "button", "Leave workspace")).toThrow();
  });
});
