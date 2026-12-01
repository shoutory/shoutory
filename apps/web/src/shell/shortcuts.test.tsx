import { afterEach, describe, expect, it } from "vitest";
import { byText, click, closeApp, openApp, stubApi } from "../../test/support/app";
import { installEventSource } from "../../test/support/fake-event-source";

afterEach(closeApp);

async function listOn(path: string) {
  stubApi();
  // The calendar loads its screen with its route; loading it here keeps that wait out of the test.
  await import("../features/calendar/calendar-page");
  const { host } = await openApp(path);
  click(byText(host, "button", "Account"));
  click(byText(document.body, "button", "Keyboard shortcuts"));
  const dialog = document.querySelector('[role="dialog"]');
  const name = document.getElementById(dialog?.getAttribute("aria-labelledby") ?? "")?.textContent;
  return {
    name,
    rows: [...(dialog?.querySelectorAll("dt, dd") ?? [])].map((cell) => cell.textContent),
    text: dialog?.textContent ?? "",
  };
}

describe("the keyboard shortcuts list", () => {
  it("opens from the account menu and names every shortcut that works here with what it does", async () => {
    const list = await listOn("/w/w1");
    expect(list.name).toBe("Keyboard shortcuts");
    expect(list.rows).toEqual(["Ctrl/Cmd+K", "Switch workspace"]);
  });

  it("leaves out Ctrl/Cmd+K with no workspace open, and says there is nothing to list", async () => {
    const list = await listOn("/account/profile");
    expect(list.rows).toEqual([]);
    expect(list.text).toContain("There are no keyboard shortcuts on this screen.");
  });

  it("lists the move key on the calendar only, in capitals", async () => {
    installEventSource();
    const list = await listOn("/w/w1/calendar?view=week&date=2026-12-02");
    expect(list.rows).toEqual([
      "Ctrl/Cmd+K",
      "Switch workspace",
      "M",
      "Move the post you are on to another day (calendar)",
    ]);
  });

  it("shows the key the person chose on the calendar, and not the default", async () => {
    localStorage.setItem("shoutory.move_key", "j");
    installEventSource();
    const list = await listOn("/w/w1/calendar?view=week&date=2026-12-02");
    expect(list.rows).toContain("J");
    expect(list.rows).not.toContain("M");
  });

  it("leaves the move key out while single-key shortcuts are off", async () => {
    localStorage.setItem("shoutory.shortcuts", "off");
    installEventSource();
    const list = await listOn("/w/w1/calendar?view=week&date=2026-12-02");
    expect(list.rows).toEqual(["Ctrl/Cmd+K", "Switch workspace"]);
  });
});
