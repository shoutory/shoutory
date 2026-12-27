import { afterEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  click,
  closeApp,
  ORGS,
  openApp,
  pageOf,
  settle,
  stubApi,
  type,
} from "../../test/support/app";

afterEach(() => {
  vi.unstubAllGlobals();
  closeApp();
});

const PASSWORD = "correct horse battery 7";

describe("a new password", () => {
  it("is told how long it must be before anything is sent", async () => {
    stubApi({});
    const { host } = await openApp("/sign-up");
    await settle();
    expect(host.querySelector("form")?.textContent).toContain("At least 15 characters.");
  });
});

describe("a form that refused what was typed", () => {
  it.each([
    {
      form: "a new password",
      path: "/sign-up",
      others: { name: "Sam Sample", email: "new@example.test" },
      field: "password",
      bad: "too short pw 1",
      good: PASSWORD,
      button: "Create account",
      call: "/api/auth/sign-up/email",
      sent: { password: PASSWORD },
    },
    {
      form: "the profile name",
      path: "/account/profile",
      others: {},
      field: "name",
      bad: "",
      good: "New Name",
      button: "Save",
      call: "/api/auth/profile",
      sent: { name: "New Name" },
    },
    {
      form: "the company session length",
      path: "/o/o1/sso",
      others: {},
      field: "hours",
      bad: "25",
      good: "8",
      button: "Save lifetime",
      call: "/sso/session-lifetime",
      sent: { hours: 8 },
    },
  ])("$form is sent once, with the text put right", async (row) => {
    const stub = stubApi({ organizations: pageOf(ORGS) });
    const { host } = await openApp(row.path);
    await settle();
    const fill = (name: string, value: string) =>
      type(host.querySelector(`input[name="${name}"]`) as HTMLInputElement, value);
    const submit = async () => {
      click(byText(host, "button", row.button));
      await settle();
    };
    for (const [name, value] of Object.entries(row.others)) fill(name, value);
    fill(row.field, row.bad);
    await submit();
    fill(row.field, row.good);
    await submit();
    const bodies = stub.mock.calls
      .filter(([path]) => path.includes(row.call))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies).toEqual([expect.objectContaining(row.sent)]);
  });
});
