import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  pageOf,
  refusal,
  roleOf,
  settle,
  stubApi,
  type,
  WORKSPACES,
} from "../../../test/support/app";
import type { Policy } from "./agents-data";
import { meterOf, parseCap } from "./agents-data";

// The agent settings: each key and app with its mode, cap and meter; a change is described first, confirmed with a
// step-up, and shown only after the server answered. An Editor sees nothing and asks the server for nothing.
const policy = (change: Partial<Policy> = {}): Policy => ({
  id: "policy-1",
  kind: "key",
  name: "Zapier",
  mode: "bounded",
  daily_post_cap: 3,
  allowed_kinds: ["create_draft", "schedule"],
  version: 1,
  posts_used_today: 1,
  approval_origins: [],
  public_id: null,
  holder_name: null,
  granted_at: null,
  ...change,
});

type Call = { method: string; path: string; body: unknown };
const onlyPermissions = (permissions: string[]) =>
  pageOf(
    WORKSPACES.map((workspace) =>
      workspace.id === "w1" ? { ...workspace, role: "editor", role_name: "Editor", permissions } : workspace,
    ),
  );

interface Setup {
  rows?: () => Policy[];
  role?: string;
  permissions?: string[];
  save?: () => Response;
  /** The password was given a moment ago, so a save asks for nothing. */
  recentStepUp?: boolean;
}

function stubAgents(setup: Setup = {}) {
  let verified = setup.recentStepUp ?? false;
  const calls: Call[] = [];
  stubApi({
    workspaces: setup.permissions ? onlyPermissions(setup.permissions) : roleOf(setup.role ?? "owner"),
    verifyPassword: () => {
      verified = true;
      return json({ status: true });
    },
  });
  const inner = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const { pathname } = new URL(path, "http://same-origin.invalid");
      const method = init?.method ?? "GET";
      if (!pathname.includes("/agent-policies")) return inner(path, init);
      calls.push({ method, path: pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (method === "GET") {
        return Promise.resolve(json({ data: (setup.rows ?? (() => []))(), meta: { next_cursor: null } }));
      }
      if (!verified) return Promise.resolve(refusal("step_up_required", 403, { method: "password" }));
      return Promise.resolve((setup.save ?? (() => json({ data: { version: 2 } })))());
    }),
  );
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  closeApp();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement;
const open = (locale: "en" | "ar" = "en") => openApp("/w/w1/settings/agents", locale);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');

describe("the list of agents", () => {
  it.each([
    [1, "within"],
    [3, "at_cap"],
    [4, "over"],
  ])("shows %s used of three as the state %s, with its value in words", async (used, state) => {
    stubAgents({ rows: () => [policy({ posts_used_today: used })] });
    await open();
    expect(byId("agent-meter").getAttribute("data-state")).toBe(state);
    expect(byId("agent-meter").textContent).toContain(`${used} of 3 posts used today`);
  });

  it("says there are no agents yet", async () => {
    stubAgents();
    const { host } = await open();
    expect(host.textContent).toContain("No agents yet");
  });

  it("tells a role without the permission to ask an owner, and reads nothing", async () => {
    const calls = stubAgents({ role: "editor" });
    const { host } = await open();
    expect(host.textContent).toContain("You need the permission");
    expect(calls).toEqual([]);
  });

  it("shows a holder of developers.manage alone the policy to read, with nothing to change", async () => {
    stubAgents({ rows: () => [policy()], permissions: ["developers.manage"] });
    const { host } = await open();
    expect(host.textContent).toContain("Zapier");
    expect(byId("agent-save")).toBeNull();
    expect((byId("agent-cap") as HTMLInputElement).readOnly).toBe(true);
  });

  it("says nothing of publishing for an agent whose kinds let it write drafts alone", async () => {
    stubAgents({ rows: () => [policy({ allowed_kinds: ["create_draft"] })] });
    await open();
    expect(byId("agent-mode").textContent).not.toContain("publishes directly");
  });

  it.each([
    ["no way of sending", [], "This agent publishes directly, within its daily limit"],
    ["every way", ["api", "mcp", "cli"], "Posts from this agent wait for approval first."],
    [
      "one way",
      ["mcp"],
      "Posts this agent sends through an AI assistant wait for approval first. Through the API and the command line they do not.",
    ],
  ] as const)("says where the posts of the agent wait: %s", async (_name, origins, words) => {
    stubAgents({ rows: () => [policy({ approval_origins: [...origins] })] });
    await open();
    expect(byId("agent-mode").textContent?.replace(/[\u2066-\u2069]/g, "")).toBe(words);
  });

  it("offers no control that approves everything automatically", async () => {
    stubAgents({ rows: () => [policy()] });
    const { host } = await open();
    expect(host.textContent?.toLowerCase()).not.toContain("auto");
  });
});

describe("agents of one name", () => {
  const APP = { kind: "app" } as const;
  it.each([
    [
      "two keys",
      [policy({ id: "p1", public_id: "abc123xyz" }), policy({ id: "p2", public_id: "def456xyz" })],
      ["shy_abc123", "shy_def456"],
    ],
    [
      "two grants of one app",
      [
        policy({ ...APP, id: "p1", holder_name: "Sara", granted_at: "2026-03-05T10:00:00.000Z" }),
        policy({ ...APP, id: "p2", holder_name: "Omar", granted_at: "2026-04-07T10:00:00.000Z" }),
      ],
      ["Sara, connected Mar 5, 2026", "Omar, connected Apr 7, 2026"],
    ],
  ])("are told apart: %s", async (_what, rows, each) => {
    stubAgents({ rows: () => rows });
    await open();
    const cards = [...document.querySelectorAll('[data-testid="agent-policy"]')].map((card) =>
      // Inside the heading, so that a person who moves by headings hears two different ones.
      card.querySelector("h2")?.textContent?.replace(/[⁦-⁩]/g, ""),
    );
    expect(cards).toHaveLength(2);
    for (const [at, words] of each.entries()) expect(cards[at]).toContain(words);
  });
});

describe("a number of posts in Arabic", () => {
  it.each([
    [1, "من منشور واحد"],
    [2, "من منشورين"],
    [3, "من 3 منشورات"],
    [11, "من 11 منشورًا"],
    [100, "من 100 منشور"],
  ])("counts a daily limit of %s in its own form", async (cap, words) => {
    stubAgents({ rows: () => [policy({ daily_post_cap: cap, posts_used_today: 0 })] });
    await open("ar");
    expect(byId("agent-meter").textContent).toContain(words);
  });

  it.each([
    [1, "حتى منشور واحد"],
    [2, "حتى منشورين"],
    [11, "حتى 11 منشورًا"],
  ])("counts a limit of %s the same way before publishing is allowed again", async (cap, words) => {
    stubAgents({ rows: () => [policy({ mode: "supervised", daily_post_cap: cap })] });
    await open("ar");
    click(document.querySelector('[data-testid="agent-policy"] input[type="checkbox"]') as HTMLInputElement);
    click(byId("agent-save"));
    await settle();
    expect(dialog()?.textContent).toContain(words);
  });
});

const WAITING = "Requests already waiting stay waiting.";
const WAITING_AR = "الطلبات المنتظرة تبقى منتظرة.";

describe("what ending supervision promises", () => {
  it.each([
    ["en", [], `Zapier may publish directly again, up to 3 posts a day. ${WAITING}`],
    [
      "en",
      ["api", "mcp", "cli"],
      `Posts from Zapier go back to waiting for approval, as this workspace requires. ${WAITING}`,
    ],
    [
      "en",
      ["mcp"],
      `Posts Zapier sends through an AI assistant wait for approval first. Through the API and the command line it may publish directly again, up to 3 posts a day. ${WAITING}`,
    ],
    ["ar", [], `يستطيع Zapier النشر مباشرةً من جديد، حتى 3 منشورات في اليوم. ${WAITING_AR}`],
    [
      "ar",
      ["api", "mcp", "cli"],
      `تعود منشورات Zapier إلى انتظار الموافقة، كما تشترط مساحة العمل هذه. ${WAITING_AR}`,
    ],
    [
      "ar",
      ["mcp"],
      `المنشورات التي يرسلها Zapier عبر مساعد ذكاء اصطناعي تنتظر الموافقة أولًا. وعبر واجهة API وسطر الأوامر يستطيع النشر مباشرةً من جديد، حتى 3 منشورات في اليوم. ${WAITING_AR}`,
    ],
  ] as const)("says in %s what waits when %j need approval", async (locale, origins, words) => {
    stubAgents({ rows: () => [policy({ mode: "supervised", approval_origins: [...origins] })] });
    await open(locale);
    click(document.querySelector('[data-testid="agent-policy"] input[type="checkbox"]') as HTMLInputElement);
    click(byId("agent-save"));
    await settle();
    expect(dialog()?.textContent?.replace(/[\u2066-\u2069]/g, "")).toContain(words);
  });
});

describe("what ending supervision says of publishing", () => {
  it.each([
    [["create_draft"], false],
    [["delete"], false],
    [["create_draft", "schedule"], true],
    [["publish_now"], true],
  ])("for an agent that may %j it speaks of publishing: %s", async (allowed_kinds, publishes) => {
    stubAgents({ rows: () => [policy({ mode: "supervised", allowed_kinds })] });
    await open();
    click(document.querySelector('[data-testid="agent-policy"] input[type="checkbox"]') as HTMLInputElement);
    click(byId("agent-save"));
    await settle();
    const said = dialog()?.textContent ?? "";
    expect(/publish/i.test(said)).toBe(publishes);
    expect(said).toContain(WAITING);
  });
});

describe("changing a policy", () => {
  it("describes the effect first, asks for a step-up and sends the change once the person confirms", async () => {
    const calls = stubAgents({ rows: () => [policy()] });
    await open();
    click(byId("agent-save"));
    await settle();
    expect(dialog()).toBeNull();
    const toggle = document.querySelector<HTMLInputElement>(
      '[data-testid="agent-policy"] input[type="checkbox"]',
    );
    click(toggle as HTMLInputElement);
    click(byId("agent-save"));
    await settle();
    expect(dialog()?.textContent).toContain("waits in Approvals until a person allows it");
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
    click(byId("confirm-run"));
    await confirmPassword();
    await settle();
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([
      {
        expected_version: 1,
        mode: "supervised",
        daily_post_cap: 3,
        allowed_kinds: ["create_draft", "schedule"],
      },
    ]);
  });
});

describe("a save made from an old version", () => {
  it("says someone changed it first, and reads the settings again once the dialog is closed", async () => {
    const calls = stubAgents({
      rows: () => [policy()],
      recentStepUp: true,
      save: () => refusal("conflict", 409, { reason: "version_changed" }),
    });
    await open();
    const supervise = '[data-testid="agent-policy"] input[type="checkbox"]';
    click(document.querySelector<HTMLInputElement>(supervise) as HTMLInputElement);
    click(byId("agent-save"));
    await settle();
    click(byId("confirm-run"));
    await settle();
    expect(dialog()?.textContent).toContain("Someone changed this agent first");
    const reads = () => calls.filter((call) => call.method === "GET").length;
    const before = reads();
    click(byId("confirm-cancel"));
    await settle();
    expect(reads()).toBe(before + 1);
  });
});

describe("the cap field", () => {
  it("refuses a cap that is not a whole number from 0 to 1000 and sends nothing", async () => {
    const calls = stubAgents({ rows: () => [policy()] });
    await open();
    type(byId("agent-cap") as HTMLInputElement, "1001");
    click(byId("agent-save"));
    await settle();
    expect(dialog()).toBeNull();
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });
});

describe("the arithmetic of the meter and the cap field", () => {
  it.each([
    [{ daily_post_cap: 3, posts_used_today: 2 }, "within"],
    [{ daily_post_cap: 3, posts_used_today: 3 }, "at_cap"],
    [{ daily_post_cap: 3, posts_used_today: 4 }, "over"],
    [{ daily_post_cap: 0, posts_used_today: 0 }, "at_cap"],
  ])("reads %j as %s", (counts, state) => {
    expect(meterOf(counts)).toBe(state);
  });

  it.each([
    ["3", 3],
    [" 12 ", 12],
    ["1000", 1000],
    ["1001", null],
    ["-1", null],
    ["2.5", null],
    ["", null],
    ["0x10", null],
  ])("reads the typed cap %j as %j", (text, cap) => {
    expect(parseCap(text)).toBe(cap);
  });
});
