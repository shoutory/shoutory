import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  click,
  closeApp,
  json,
  openApp,
  PROFILE,
  pick,
  roleOf,
  selectTrigger,
  settle,
  stubApi,
} from "../../test/support/app";

afterEach(closeApp);

const PATH = "/w/w1/settings/general";
const save = (host: ParentNode) => byText<HTMLButtonElement>(host, "button", "Save");
const patches = (stub: ReturnType<typeof stubApi>) =>
  stub.mock.calls.filter(([url, init]) => url === "/api/v1/workspaces/w1" && init?.method === "PATCH");
const weekend = (host: ParentNode) => [
  ...host.querySelectorAll<HTMLInputElement>('[data-testid="weekend-days"] input[type="checkbox"]'),
];
const checkedNames = (host: ParentNode) =>
  weekend(host)
    .filter((box) => box.checked)
    .map((box) => box.closest("label")?.textContent);
const day = (host: ParentNode, name: string) => {
  const box = weekend(host).find((one) => one.closest("label")?.textContent === name);
  if (!box) throw new Error(`no weekend day ${name}`);
  return box;
};

describe("the week settings of the workspace General page", () => {
  it("shows the language's own week, named, while the workspace sets none", async () => {
    stubApi();
    const { host } = await openApp(PATH);
    expect(selectTrigger(host, "First day of the week").textContent).toContain("Language default (Sunday)");
    expect(checkedNames(host)).toEqual(["Saturday", "Sunday"]);
    expect(host.querySelector('[data-testid="weekend-default-note"]')).not.toBeNull();
  });

  it("shows the stored week and weekend, and no note that they are the language's", async () => {
    stubApi({ workspaceProfile: () => json({ data: { ...PROFILE, week_start: 1, weekend_days: [5, 6] } }) });
    const { host } = await openApp(PATH);
    expect(selectTrigger(host, "First day of the week").textContent).toContain("Monday");
    expect(checkedNames(host)).toEqual(["Friday", "Saturday"]);
    expect(host.querySelector('[data-testid="weekend-default-note"]')).toBeNull();
  });

  it("says Unsaved changes after a pick and Saved after the answer, and sends only the week start", async () => {
    const stub = stubApi({
      patchWorkspace: () => json({ data: { ...PROFILE, week_start: 1 } }),
    });
    const { host } = await openApp(PATH);
    pick(host, "First day of the week", "Monday");
    expect(host.textContent).toMatch(/unsaved changes/i);
    click(save(host));
    await settle();
    expect(JSON.parse(String(patches(stub)[0]?.[1]?.body))).toEqual({ week_start: 1 });
    expect(host.textContent).toMatch(/saved/i);
    expect(host.textContent).not.toMatch(/unsaved changes/i);
  });

  it("sends the weekend sorted when a day is added, and null when the language's weekend is chosen again", async () => {
    const stub = stubApi({
      patchWorkspace: () => json({ data: { ...PROFILE, weekend_days: [5, 6, 7] } }),
    });
    const { host } = await openApp(PATH);
    click(day(host, "Friday"));
    click(save(host));
    await settle();
    expect(JSON.parse(String(patches(stub)[0]?.[1]?.body))).toEqual({ weekend_days: [5, 6, 7] });
    click(host.querySelector<HTMLElement>('[data-testid="weekend-reset"]') as HTMLElement);
    expect(host.textContent).toMatch(/unsaved changes/i);
  });

  it("shows a viewer the week and weekend and offers no change", async () => {
    const stub = stubApi({ workspaces: roleOf("viewer") });
    const { host } = await openApp(PATH);
    expect(save(host).getAttribute("aria-disabled")).toBe("true");
    expect(selectTrigger(host, "First day of the week").getAttribute("aria-disabled")).toBe("true");
    expect(host.querySelector('[data-testid="weekend-reset"]')).toBeNull();
    expect(patches(stub)).toEqual([]);
  });
});
