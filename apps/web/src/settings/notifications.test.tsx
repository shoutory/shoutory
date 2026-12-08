import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, refusal, settle } from "../../test/support/app";
import { byId, type Call, stubComposerApi } from "../../test/support/composer-api";

// The notification settings (T-05): the matrix of event groups by route, each switch saving on its own and showing its
// new position only after the server answered, the digest schedule and its state. The states are named by test ids and
// roles; no catalog string is asserted.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const GROUP_IDS = [
  "approval_requests",
  "approval_results",
  "post_failed",
  "post_missed",
  "post_held",
  "needs_check",
  "channel_access",
  "feed_stopped",
];
const preferences = (digest: Record<string, unknown> = {}) => ({
  groups: GROUP_IDS.map((event_group) => ({ event_group, in_app: true, email: true, digest: false })),
  target_kinds: [],
  digest: {
    frequency: null,
    local_time: null,
    zone: null,
    workspace_zone: "Europe/Berlin",
    last_state: null,
    ...digest,
  },
});

interface Setup {
  read?: () => Response | Promise<Response>;
  answer?: (call: Call) => Response | Promise<Response> | undefined;
}
async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    answer: (call) => {
      if (call.method === "GET" && call.path === "notification-preferences")
        return (setup.read ?? (() => json({ data: preferences() })))();
      if (call.method === "GET" && call.path === "notification-targets") return refusal("forbidden", 403);
      return setup.answer?.(call);
    },
  });
  await openApp("/w/w1/settings/notifications", locale);
  await settle();
  return stub;
}
const switchOf = (group: string, column: number) =>
  document.querySelectorAll(`[data-testid="group-${group}"] input`)[column] as HTMLInputElement;
const busy = () => document.querySelector('[role="status"][aria-busy="true"]');

describe("the digest form shows an example zone", () => {
  it("names a time zone before anything is typed", async () => {
    await open();
    expect((byId("digest-zone") as HTMLInputElement).placeholder).toBe("Asia/Riyadh");
  });
});

describe("the states of the notification settings", () => {
  it("gives the matrix table an accessible name", async () => {
    await open();
    const table = byId("notification-matrix")?.querySelector("table");
    const heading = document.getElementById(table?.getAttribute("aria-labelledby") ?? "");
    expect([heading?.tagName, heading?.textContent]).toEqual(["H2", "What reaches you"]);
  });

  it("keeps a slow read quiet for 300 ms and then shows a busy status", async () => {
    await open({ read: () => new Promise<Response>(() => undefined) });
    expect(byId("notifications-settings")).toBeNull();
    expect(busy()?.textContent).toBe("");
    await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
    expect(busy()?.textContent).not.toBe("");
  });

  it("answers a failed read with an alert and no matrix", async () => {
    await open({ read: () => refusal("service_unavailable", 503) });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(byId("notification-matrix")).toBeNull();
  });

  it("lists the eight groups with their defaults, the web push column marked, and no digest failure", async () => {
    await open();
    expect(document.querySelectorAll('[data-testid^="group-"]')).toHaveLength(8);
    expect([
      switchOf("post_failed", 0).checked,
      switchOf("post_failed", 1).checked,
      switchOf("post_failed", 2).checked,
    ]).toEqual([true, true, false]);
    expect(document.querySelectorAll("th[scope='col']")).toHaveLength(5);
    expect(byId("digest-failed")).toBeNull();
  });

  it("opens in Arabic with the same matrix", async () => {
    await open({}, "ar");
    expect(document.querySelectorAll('[data-testid^="group-"]')).toHaveLength(8);
  });
});

describe("a switch", () => {
  it("is busy until the server answers, and moves only then, with the group, route and value sent", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sent: unknown;
    await open({
      answer: (call) => {
        if (call.method !== "PUT" || call.path !== "notification-preferences") return undefined;
        sent = call.body;
        return held.then(() => json({ data: { enabled: false } }));
      },
    });
    await click(switchOf("post_failed", 1));
    expect(sent).toEqual({ event_group: "post_failed", channel: "email", enabled: false });
    expect(switchOf("post_failed", 1).getAttribute("aria-busy")).toBe("true");
    expect(switchOf("post_failed", 1).checked).toBe(true);
    release();
    await settle();
    expect(switchOf("post_failed", 1).checked).toBe(false);
    expect(switchOf("post_failed", 1).getAttribute("aria-busy")).toBeNull();
  });

  it("stays where it was and says so when the server refuses", async () => {
    await open({
      answer: (call) =>
        call.method === "PUT" && call.path === "notification-preferences"
          ? refusal("service_unavailable", 503)
          : undefined,
    });
    await click(switchOf("post_failed", 2));
    await settle();
    expect(switchOf("post_failed", 2).checked).toBe(false);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("the keyboard path of the notification settings", () => {
  // A native switch input moves with Space in a browser, which the journey of the end-to-end suite presses; here the
  // controls are checked to be in the tab order and to carry their names.
  it("leaves every control of the matrix and the digest in the tab order, each switch named by its label", async () => {
    await open();
    const controls = [
      ...document.querySelectorAll('[data-testid="notifications-settings"] :is(input, button, a[href])'),
    ];
    expect(controls.length).toBeGreaterThan(24);
    expect(controls.filter((control) => control.getAttribute("tabindex") === "-1")).toEqual([]);
    const switches = [...document.querySelectorAll<HTMLInputElement>('[data-testid^="group-"] input')];
    expect(switches).toHaveLength(24);
    expect(switches.filter((input) => (input.labels?.[0]?.textContent ?? "").trim() === "")).toEqual([]);
    act(() => switches[0]?.focus());
    expect(document.activeElement).toBe(switches[0]);
  });
});

describe("the digest block", () => {
  it("sends the schedule with an empty zone as null and says it was saved", async () => {
    let sent: unknown;
    await open({
      answer: (call) => {
        if (call.method !== "PUT" || call.path !== "notification-preferences/digest-schedule")
          return undefined;
        sent = call.body;
        return json({ data: { frequency: "daily" } });
      },
    });
    await click(byId("digest-save") as HTMLElement);
    await settle();
    expect(sent).toEqual({ frequency: "daily", local_time: "08:00", zone: null });
    expect(byId("digest-saved")?.textContent).not.toBe("");
  });

  it("shows the failure of the last digest and nothing for an empty period", async () => {
    await open({ read: () => json({ data: preferences({ last_state: "failed" }) }) });
    expect(byId("digest-failed")).not.toBeNull();
    closeApp();
    await open({ read: () => json({ data: preferences({ last_state: "sent" }) }) });
    expect(byId("digest-failed")).toBeNull();
  });
});
