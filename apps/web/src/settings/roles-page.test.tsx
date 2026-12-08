import { ROLE_PERMISSIONS } from "@shoutory/core/authz";
import { afterEach, describe, expect, it } from "vitest";
import {
  builtInRoles,
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  json,
  needsPassword,
  openApp,
  pageOf,
  refusal,
  roleOf,
  rowOf,
  settle,
  stubApi,
  type,
  WORKSPACES,
} from "../../test/support/app";

afterEach(() => {
  localStorage.removeItem("shoutory.digits");
  closeApp();
});

const LEAD = {
  id: "role-lead",
  key: "custom_1a2b3c4d5e6f",
  name: "Social lead",
  permissions: ["posts.view", "posts.edit", "channels.view", "channels.manage"],
  custom: true,
  member_count: 2,
  invitation_count: 1,
};
const withLead = () => json({ data: [...builtInRoles(), LEAD] });
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const box = (code: string) =>
  dialog().querySelector<HTMLInputElement>(`[data-testid="role-code-${code}"] input`) as HTMLInputElement;
const submit = () => click(dialog().querySelector<HTMLElement>('[data-testid="role-submit"]') as HTMLElement);
const groupNames = () =>
  [...dialog().querySelectorAll('[role="group"]')].map(
    (group) => document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent ?? "",
  );
const bodyOf = (call: unknown[] | undefined) =>
  JSON.parse(String((call?.[1] as RequestInit | undefined)?.body));

async function openRoles(caller: string, api = {}) {
  const stub = stubApi({ workspaces: roleOf(caller), ...api });
  const opened = await openApp("/w/w1/settings/roles");
  return { stub, ...opened };
}

async function cloneEditor(api = {}) {
  const opened = await openRoles("owner", api);
  click(byText(rowOf(opened.host, "Editor"), "button", "Clone"));
  await settle();
  return opened;
}

describe("the roles page states", () => {
  it("holds a busy status region while the roles are read", async () => {
    const { host } = await openRoles("owner", { roles: () => new Promise<Response>(() => undefined) });
    expect(host.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  });

  it("shows a failed read as an error with a retry, never as an empty list", async () => {
    const { host } = await openRoles("owner", { roles: () => refusal("server_error", 500) });
    expect(host.querySelector('main [role="alert"]')).not.toBeNull();
    expect(byText(host, "button", "Retry")).toBeDefined();
  });

  it("lists the built-in roles, which have no edit or archive, and says no custom role exists yet", async () => {
    const { host } = await openRoles("owner");
    const editor = rowOf(host, "Editor");
    expect([...editor.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual([
      "Clone Editor",
    ]);
    expect(host.textContent).toMatch(/no custom roles yet/i);
  });

  it("lists a custom role with its codes, members and invitations, and edit and archive controls", async () => {
    const { host } = await openRoles("owner", { roles: withLead });
    const row = rowOf(host, "Social lead");
    const cells = [...row.querySelectorAll("td")].map((cell) => cell.textContent?.trim());
    expect(cells.slice(0, 4)).toEqual(["Social lead", "4", "2", "1"]);
    expect(
      [...row.querySelectorAll("button")].map((b) => b.textContent?.replace(/\s+/g, " ").trim()),
    ).toEqual(["Edit Social lead", "Clone Social lead", "Archive Social lead"]);
  });

  it.each(["editor", "approver", "viewer"])(
    "a %s sees the page unavailable, who can grant access, and no roles call",
    async (caller) => {
      const { stub, host } = await openRoles(caller);
      // It names the permission the page really needs, not a role that a custom role may not be.
      expect(host.textContent).toMatch(/permission to manage settings, members and approval policy/i);
      expect(host.textContent).not.toMatch(/admin role/i);
      expect(callsTo(stub, "GET", "/roles")).toHaveLength(0);
    },
  );

  it("is not found in a personal workspace", async () => {
    const personal = WORKSPACES.map((one) =>
      one.id === "w1" ? { ...one, organization_type: "personal" } : one,
    );
    const { host } = await openRoles("owner", { workspaces: pageOf(personal) });
    expect(host.textContent).not.toMatch(/New role/);
  });
});

describe("the Roles link of the side rail", () => {
  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
  ])("for a %s is present: %s", async (caller, present) => {
    const { host } = await openRoles(caller);
    expect(host.querySelector('nav a[href="/w/w1/settings/roles"]') !== null).toBe(present);
  });
});

describe("cloning a built-in role", () => {
  it("opens with the Editor codes, a copy name and no code only the Owner holds", async () => {
    await cloneEditor();
    expect((dialog().querySelector('input[name="name"]') as HTMLInputElement).value).toBe("Editor copy");
    const checked = [...dialog().querySelectorAll<HTMLInputElement>('[data-testid^="role-code-"] input')]
      .filter((input) => input.checked)
      .map((input) =>
        (input.closest("[data-testid]") as HTMLElement).dataset.testid?.replace("role-code-", ""),
      );
    expect(new Set(checked)).toEqual(new Set(ROLE_PERMISSIONS.editor));
    for (const only of ["publish.override", "keys.auto_approve", "workspace.danger"])
      expect(dialog().querySelector(`[data-testid="role-code-${only}"]`)).toBeNull();
  });

  it("removes one code, asks the password, sends the remaining codes, closes after the answer and reads again", async () => {
    const { stub } = await cloneEditor(needsPassword("createRole", () => json({ data: LEAD }, 201)));
    click(box("library.edit"));
    await settle();
    submit();
    await settle();
    await confirmPassword();
    await settle();
    const sent = callsTo(stub, "POST", "/roles").map(bodyOf);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({
      name: "Editor copy",
      permissions: ROLE_PERMISSIONS.editor.filter((code) => code !== "library.edit"),
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(callsTo(stub, "GET", "/roles")).toHaveLength(2);
  });

  it("leaves out the codes the person does not hold and says so", async () => {
    const holds = ["settings.manage", "posts.view", "posts.edit", "channels.view"];
    const workspaces = pageOf(
      WORKSPACES.map((one) =>
        one.id === "w1" ? { ...one, role: "custom_x", role_name: "Custom", permissions: holds } : one,
      ),
    );
    const { host } = await openRoles("owner", { workspaces });
    click(byText(rowOf(host, "Editor"), "button", "Clone"));
    await settle();
    expect(dialog().textContent).toMatch(/left out of this copy/i);
    expect(box("library.view").checked).toBe(false);
    expect(box("library.view").getAttribute("aria-readonly")).toBe("true");
    expect(dialog().textContent).toMatch(/do not hold this permission/i);
  });
});

describe("the permission checklist", () => {
  const open = async () => {
    const opened = await openRoles("owner");
    click(byText(opened.host, "button", "New role"));
    await settle();
    return opened;
  };

  it("groups the codes by area, each area a labelled group", async () => {
    await open();
    expect(groupNames()).toEqual([
      "Posts and approvals",
      "Channels",
      "Library",
      "Inbox",
      "Analytics",
      "Developers",
      "Workspace and clients",
    ]);
  });

  it("starts with the one code every role holds, and it cannot be unchecked", async () => {
    await open();
    expect(box("posts.view").checked).toBe(true);
    click(box("posts.view"));
    await settle();
    expect(box("posts.view").checked).toBe(true);
  });

  it("turns on the view code of an area with its other codes and keeps it on while they are", async () => {
    await open();
    click(box("channels.manage"));
    await settle();
    expect([box("channels.view").checked, box("channels.view").getAttribute("aria-readonly")]).toEqual([
      true,
      "true",
    ]);
    click(box("channels.view"));
    await settle();
    expect(box("channels.view").checked).toBe(true);
    click(box("channels.manage"));
    await settle();
    click(box("channels.view"));
    await settle();
    expect(box("channels.view").checked).toBe(false);
  });

  it("keeps every box a focusable input, also the locked one, so the keyboard reaches and explains it", async () => {
    await open();
    for (const code of ["posts.view", "inbox.act", "settings.manage"]) {
      expect([box(code).disabled, box(code).tabIndex]).toEqual([false, 0]);
    }
    click(box("inbox.act"));
    await settle();
    expect([box("inbox.act").checked, box("inbox.view").checked]).toEqual([true, true]);
  });
});

describe("a locked permission says why", () => {
  // The words sit next to the box, visible, and are tied to it for a screen reader.
  const why = (code: string) => {
    const ids = (box(code).getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
    return ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
  };
  const open = async () => {
    const opened = await openRoles("owner");
    click(byText(opened.host, "button", "New role"));
    await settle();
    return opened;
  };

  it("posts.view: every role holds it", async () => {
    await open();
    expect(why("posts.view")).toMatch(/every role holds this/i);
  });

  it("a view code kept on by the other codes of its area says they need it, and says nothing once free", async () => {
    await open();
    click(box("channels.manage"));
    await settle();
    expect(why("channels.view")).toMatch(/other permissions of this area need it/i);
    click(box("channels.manage"));
    await settle();
    expect(why("channels.view")).toBe("");
  });
});

describe("saving a role", () => {
  const openNew = async (api = {}) => {
    const opened = await openRoles("owner", api);
    click(byText(opened.host, "button", "New role"));
    await settle();
    return opened;
  };

  it("refuses an empty name before any call and says what to do", async () => {
    const { stub } = await openNew();
    submit();
    await settle();
    expect(callsTo(stub, "POST", "/roles")).toHaveLength(0);
    expect(dialog().textContent).toMatch(/enter a name/i);
  });

  it("keeps the dialog open while the call runs, and a second press sends one POST", async () => {
    let verified = false;
    const { stub } = await openNew({
      createRole: () =>
        verified ? new Promise<Response>(() => undefined) : refusal("step_up_required", 403),
      verifyPassword: () => {
        verified = true;
        return json({ status: true });
      },
    });
    type(dialog().querySelector('input[name="name"]') as HTMLInputElement, "Reviewer");
    submit();
    await settle();
    await confirmPassword();
    submit();
    await settle();
    expect(callsTo(stub, "POST", "/roles").length).toBe(2);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(dialog().querySelector('[data-testid="role-submit"]')?.getAttribute("aria-busy")).toBe("true");
  });

  it.each([
    ["a name already used", refusal("conflict", 409, { reason: "name_taken" }), /name is already used/i],
    ["the cap of custom roles", refusal("limit_reached", 409, { reason: "role_cap" }), /50 custom roles/i],
    ["a refusal of the caller's rank", refusal("forbidden", 403), /cannot make that change/i],
  ])("%s has its own words and keeps the dialog", async (_name, answer, words) => {
    await openNew({ createRole: () => answer.clone() });
    type(dialog().querySelector('input[name="name"]') as HTMLInputElement, "Reviewer");
    submit();
    await settle();
    expect(dialog().textContent).toMatch(words);
  });
});

describe("editing a custom role", () => {
  it("opens with the saved name and codes and sends the changed codes with PATCH", async () => {
    const { stub, host } = await openRoles("owner", {
      roles: withLead,
      updateRole: () => json({ data: LEAD }),
    });
    click(byText(rowOf(host, "Social lead"), "button", "Edit"));
    await settle();
    expect(dialog().querySelector<HTMLInputElement>('input[name="name"]')?.value).toBe("Social lead");
    click(box("posts.edit"));
    await settle();
    submit();
    await settle();
    const [call] = callsTo(stub, "PATCH", "/roles/role-lead");
    expect(bodyOf(call)).toEqual({
      name: "Social lead",
      permissions: ["posts.view", "channels.view", "channels.manage"],
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("is offered, with Archive, only for a role whose codes are a strict subset of the person's own", async () => {
    const peer = {
      ...LEAD,
      id: "role-peer",
      name: "Peer role",
      permissions: ["posts.view", "settings.manage"],
    };
    const equal = pageOf(
      WORKSPACES.map((one) =>
        one.id === "w1"
          ? { ...one, role: "custom_x", role_name: "Custom", permissions: peer.permissions }
          : one,
      ),
    );
    const { host } = await openRoles("owner", {
      roles: () => json({ data: [...builtInRoles(), peer] }),
      workspaces: equal,
    });
    const labels = [...rowOf(host, "Peer role").querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(labels).toEqual(["Clone Peer role"]);
  });
});

describe("archiving a custom role", () => {
  const start = async (api = {}) => {
    const opened = await openRoles("owner", { roles: withLead, ...api });
    click(byText(rowOf(opened.host, "Social lead"), "button", "Archive"));
    await settle();
    return opened;
  };
  const confirm = () => click(byText(document.body, '[role="dialog"] button', "Archive"));

  it("shows who holds the role before anything is sent", async () => {
    const { stub } = await start();
    expect(dialog().textContent).toMatch(/members.*2/i);
    expect(dialog().textContent).toMatch(/pending invitations.*1/i);
    expect(callsTo(stub, "DELETE", "/roles")).toHaveLength(0);
  });

  it("asks the password, archives, closes and reads the list again", async () => {
    const { stub } = await start(needsPassword("archiveRole", () => json({ data: null })));
    confirm();
    await settle();
    await confirmPassword();
    await settle();
    expect(callsTo(stub, "DELETE", "/roles/role-lead")).toHaveLength(2);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(callsTo(stub, "GET", "/roles")).toHaveLength(2);
  });

  it("answers a role still in use with the uses and keeps it, changing nothing", async () => {
    const { stub } = await start({ archiveRole: () => refusal("conflict", 409, { reason: "in_use" }) });
    confirm();
    await settle();
    expect(dialog().textContent).toMatch(/still in use/i);
    expect(dialog().textContent).toMatch(/nothing was changed/i);
    expect(callsTo(stub, "GET", "/roles")).toHaveLength(1);
  });
});

describe("the counts of the roles page with Arabic-Indic digits chosen", () => {
  it("writes the member and invitation counts of the table and of the archive dialog in them", async () => {
    localStorage.setItem("shoutory.digits", "arab");
    const { host } = await openRoles("owner", { roles: withLead });
    const cells = [...rowOf(host, "Social lead").querySelectorAll("td")].map((cell) =>
      cell.textContent?.trim(),
    );
    expect(cells.slice(1, 4)).toEqual(["٤", "٢", "١"]);
    click(byText(rowOf(host, "Social lead"), "button", "Archive"));
    await settle();
    expect(dialog().textContent).toMatch(/members holding it: ٢/i);
    expect(dialog().textContent).toMatch(/invitations naming it: ١/i);
  });

  it("writes the counts of the still-in-use answer in them", async () => {
    localStorage.setItem("shoutory.digits", "arab");
    const { host } = await openRoles("owner", {
      roles: withLead,
      archiveRole: () => refusal("conflict", 409, { reason: "in_use" }),
    });
    click(byText(rowOf(host, "Social lead"), "button", "Archive"));
    await settle();
    click(byText(document.body, '[role="dialog"] button', "Archive"));
    await settle();
    expect(dialog().textContent).toMatch(/members holding it: ٢/i);
  });
});

describe("the New role action", () => {
  it.each([
    ["no custom role exists", undefined],
    ["a custom role exists", withLead],
  ])("is offered once when %s", async (_title, roles) => {
    const { host } = await openRoles("owner", roles ? { roles } : {});
    expect(host.querySelectorAll('[data-testid="role-new"]')).toHaveLength(1);
    const named = [...host.querySelectorAll("button")].filter(
      (one) => one.textContent?.trim() === "New role",
    );
    expect(named).toHaveLength(1);
  });
});

describe("the roles page in Arabic", () => {
  it("reads right to left with Arabic words and no English left over", async () => {
    stubApi({ workspaces: roleOf("owner"), roles: withLead });
    const { host } = await openApp("/w/w1/settings/roles", "ar");
    const arabic = /^[\s\p{Script=Arabic}\p{M}\d]+$/u;
    expect(host.querySelector("main h1")?.textContent).toMatch(arabic);
    click(host.querySelector('[data-testid="role-new"]') as HTMLElement);
    await settle();
    expect(dialog().querySelector("h2")?.textContent).toMatch(arabic);
    const groups = groupNames();
    expect(groups).toHaveLength(7);
    for (const label of groups) expect(label).toMatch(arabic);
  });
});
