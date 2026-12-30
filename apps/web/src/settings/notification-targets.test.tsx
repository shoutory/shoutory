import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  press as keyboard,
  openApp,
  refusal,
  roleOf,
  settle,
} from "../../test/support/app";
import { byId, type Call, stubComposerApi, typeInto } from "../../test/support/composer-api";

// The team chat targets of the notification settings (T-05): an Editor is told who manages them, an Admin sees the list
// and its failing marker, the test message is busy until the chat answered and says why it failed, an address that is
// not allowed is refused in words, and removing a target says what stops and can be cancelled.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const PREFERENCES = {
  groups: [
    {
      event_group: "post_failed",
      in_app: true,
      email: true,
      digest: false,
      default_in_app: true,
      default_email: true,
      default_digest: false,
    },
  ],
  target_kinds: [
    { kind: "slack", name: "Slack" },
    { kind: "telegram", name: "Telegram" },
  ],
  digest: { frequency: null, local_time: null, zone: null, workspace_zone: "UTC", last_state: null },
};
const target = (change: Record<string, unknown> = {}) => ({
  id: "target-1",
  kind: "slack",
  name: "Team room",
  event_groups: ["post_failed"],
  failing_since: null,
  last_error_code: null,
  ...change,
});

interface Setup {
  targets?: () => Response | Promise<Response>;
  answer?: (call: Call) => Response | Promise<Response> | undefined;
  writing?: boolean;
}
async function open(setup: Setup = {}) {
  const stub = stubComposerApi({
    workspaces: roleOf("owner", setup.writing ?? false),
    answer: (call) => {
      if (call.method === "GET" && call.path === "notification-preferences")
        return json({ data: PREFERENCES });
      if (call.method === "GET" && call.path === "notification-targets")
        return (setup.targets ?? (() => json({ data: [target()] })))();
      return setup.answer?.(call);
    },
  });
  await openApp("/w/w1/settings/notifications", "en");
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const rows = () => document.querySelectorAll('[data-testid="target-row"]');

describe("the Telegram form shows an example chat", () => {
  it("names a channel before anything is typed", async () => {
    await open({ targets: () => json({ data: [] }) });
    await press("target-add");
    await press("target-kind");
    await press("target-kind-telegram");
    expect((byId("target-chat") as HTMLInputElement).placeholder).toBe("@team_updates");
  });
});

describe("the team chat block by role and state", () => {
  it("tells an Editor who manages the targets and offers nothing", async () => {
    await open({ targets: () => refusal("forbidden", 403) });
    expect(byId("targets-forbidden")).not.toBeNull();
    expect([byId("target-add"), byId("targets-list")]).toEqual([null, null]);
  });

  it("offers the first target when there is none", async () => {
    await open({ targets: () => json({ data: [] }) });
    expect(byId("targets-empty")).not.toBeNull();
    expect(byId("target-add")).not.toBeNull();
  });

  it("lists a target with the kind from the server and marks one that is failing", async () => {
    await open({
      targets: () =>
        json({ data: [target(), target({ id: "target-2", failing_since: "2026-12-01T10:00:00Z" })] }),
    });
    expect(rows()).toHaveLength(2);
    expect(rows()[0]?.textContent).toContain("Slack");
    expect(rows()[0]?.querySelector('[data-testid="target-failing"]')).toBeNull();
    expect(rows()[1]?.querySelector('[data-testid="target-failing"]')).not.toBeNull();
  });
});

describe("the test message", () => {
  it("is busy until the chat answered and says Sent only then", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await open({
      answer: (call) =>
        call.method === "POST" && call.path === "notification-targets/target-1/test"
          ? held.then(() => json({ data: { ok: true } }))
          : undefined,
    });
    await click(byId("target-test") as HTMLElement);
    expect(byId("target-test")?.getAttribute("aria-busy")).toBe("true");
    expect(byId("target-test-ok")).toBeNull();
    release();
    await settle();
    expect(byId("target-test-ok")).not.toBeNull();
    expect(byId("target-test")?.getAttribute("aria-busy")).toBeNull();
  });

  it.each([
    "blocked_address",
    "redirect_refused",
    "timeout",
    "size_exceeded",
    "upstream_error",
    "upstream_rejected",
    "unreachable",
  ])("a failure with the cause %s is shown in words and never as the response", async (cause) => {
    await open({
      answer: (call) =>
        call.method === "POST" && call.path === "notification-targets/target-1/test"
          ? json({ data: { ok: false, cause } })
          : undefined,
    });
    await press("target-test");
    expect(byId("target-test-failed")?.textContent).not.toContain(cause);
    expect(byId("target-test-failed")?.querySelectorAll("p")).toHaveLength(2);
    expect(byId("target-test-ok")).toBeNull();
  });
});

describe("the AI key group of a target", () => {
  it.each([
    [true, true],
    [false, false],
  ])("with the writing features %s, offers the AI key group: %s", async (writing, shown) => {
    await open({ writing, targets: () => json({ data: [] }) });
    await press("target-add");
    expect(document.querySelector('[data-testid="target-group-ai_key"]') !== null).toBe(shown);
  });

  it("keeps the AI key group of a target that has it while the writing features are off", async () => {
    let sent: { event_groups?: string[] } = {};
    await open({
      targets: () => json({ data: [target({ event_groups: ["post_failed", "ai_key"] })] }),
      answer: (call) => {
        if (call.method !== "PUT") return undefined;
        sent = call.body as typeof sent;
        return json({ data: { id: "target-1" } });
      },
    });
    await press("target-rotate");
    typeInto(byId("target-url") as HTMLInputElement, "https://hooks.example.test/services/a/b/c");
    await press("target-save");
    expect(sent.event_groups).toEqual(["post_failed", "ai_key"]);
  });
});

describe("adding a target", () => {
  it("offers no published group to a team chat", async () => {
    await open({ targets: () => json({ data: [] }) });
    await press("target-add");
    expect(document.querySelector('[data-testid="target-group-post_failed"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="target-group-published"]')).toBeNull();
  });

  const fill = async () => {
    typeInto(byId("target-name") as HTMLInputElement, "Alerts");
    typeInto(byId("target-url") as HTMLInputElement, "https://hooks.example.test/services/a/b/c");
    await click(document.querySelector('[data-testid="target-group-post_failed"] input') as HTMLElement);
  };

  it("keeps Save held until the name, the address and a group are given, then sends them", async () => {
    let sent: unknown;
    await open({
      targets: () => json({ data: [] }),
      answer: (call) => {
        if (call.method !== "POST" || call.path !== "notification-targets") return undefined;
        sent = call.body;
        return json({ data: { id: "target-9" } }, 201);
      },
    });
    await press("target-add");
    expect(byId("target-save")?.getAttribute("aria-disabled")).toBe("true");
    await fill();
    expect(byId("target-save")?.getAttribute("aria-disabled")).toBeNull();
    await press("target-save");
    expect(sent).toEqual({
      kind: "slack",
      name: "Alerts",
      event_groups: ["post_failed"],
      url: "https://hooks.example.test/services/a/b/c",
    });
    expect(byId("target-form")).toBeNull();
  });

  it("refuses an address that is not allowed in words, keeps the form open and keeps what was typed", async () => {
    await open({
      targets: () => json({ data: [] }),
      answer: (call) =>
        call.method === "POST" && call.path === "notification-targets"
          ? refusal("unprocessable_content", 422, { reason: "address_not_allowed" })
          : undefined,
    });
    await press("target-add");
    await fill();
    await press("target-save");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect((byId("target-name") as HTMLInputElement).value).toBe("Alerts");
  });
});

describe("a bot token the server cannot use", () => {
  it("is named as the token and the chat, not as an address the form does not have", async () => {
    await open({
      targets: () => json({ data: [] }),
      answer: (call) =>
        call.method === "POST" && call.path === "notification-targets"
          ? refusal("unprocessable_content", 422, { reason: "address_not_allowed" })
          : undefined,
    });
    await press("target-add");
    await press("target-kind");
    await press("target-kind-telegram");
    typeInto(byId("target-name") as HTMLInputElement, "Alerts");
    typeInto(byId("target-token") as HTMLInputElement, "123:short");
    typeInto(byId("target-chat") as HTMLInputElement, "@team_updates");
    await click(document.querySelector('[data-testid="target-group-post_failed"] input') as HTMLElement);
    await press("target-save");
    const alert = document.querySelector('[role="alert"]')?.textContent;
    expect(alert).toContain("bot token");
    expect(alert).not.toContain("address");
  });
});

describe("the keyboard path of the team chat block", () => {
  const dialogs = () => document.querySelectorAll('[role="dialog"], [role="alertdialog"]');

  it("opens the add dialog with Enter and closes it with Escape", async () => {
    await open({ targets: () => json({ data: [] }) });
    const add = byId("target-add") as HTMLElement;
    act(() => add.focus());
    keyboard(add, "Enter");
    await settle();
    expect(byId("target-form")).not.toBeNull();
    keyboard(document.activeElement as HTMLElement, "Escape");
    await settle();
    expect(dialogs()).toHaveLength(0);
  });

  it("opens the removal dialog with Enter and Escape leaves the target as it was", async () => {
    await open();
    keyboard(byId("target-remove") as HTMLElement, "Enter");
    await settle();
    expect(byId("impact")).not.toBeNull();
    keyboard(document.activeElement as HTMLElement, "Escape");
    await settle();
    expect(dialogs()).toHaveLength(0);
    expect(rows()).toHaveLength(1);
  });
});

describe("removing a target", () => {
  it("says what stops, leaves the target when cancelled, and removes it when confirmed", async () => {
    const deleted: string[] = [];
    await open({
      answer: (call) => {
        if (call.method !== "DELETE") return undefined;
        deleted.push(call.path);
        return json({ data: { id: "target-1" } });
      },
    });
    await press("target-remove");
    expect(byId("impact")?.textContent).toContain("Team room");
    const cancel = [...document.querySelectorAll("button")].find(
      (button) => button.type === "button" && !button.dataset.testid,
    );
    await click(cancel as HTMLElement);
    await settle();
    expect(deleted).toEqual([]);
    expect(rows()).toHaveLength(1);
    await press("target-remove");
    await press("target-remove-confirm");
    expect(deleted).toEqual(["notification-targets/target-1"]);
  });
});
