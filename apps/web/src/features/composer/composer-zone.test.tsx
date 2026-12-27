import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  byText,
  channelPage,
  click,
  closeApp,
  combobox,
  json,
  openApp,
  PROFILE,
  refusal,
  settle,
  type,
} from "../../../test/support/app";
import {
  byId,
  type Call,
  CH,
  CHANNELS,
  callsOf,
  detailOf,
  POST,
  stubComposerApi,
  typeInto,
  VERSION_2,
  variantRow,
} from "../../../test/support/composer-api";
import { forgetZone, UNKNOWN } from "../../../test/support/unknown-zone";

// The seeded times are in December 2026: the clock starts before them, so no test depends on the day it runs.
let temporal: PropertyDescriptor | undefined;

beforeEach(() => {
  temporal = Object.getOwnPropertyDescriptor(globalThis, "Temporal");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
});

afterEach(() => {
  if (temporal) Object.defineProperty(globalThis, "Temporal", temporal);
  vi.doUnmock("temporal-polyfill/global");
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const VARIANT = "0190a000-0000-7000-8000-00000000e001";
const SCHEDULED = {
  post_id: POST,
  variant_ids: [VARIANT],
  local_due: "2026-12-01T11:00",
  due_tz: "Africa/Cairo",
  due_at: "2026-12-01T09:00:00.000Z",
};

interface Setup {
  detail?: () => Response;
  schedule?: (call: Call) => Response;
  patch?: (call: Call) => Response;
  zone?: string;
}

async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    channelList: () => channelPage(CHANNELS, null, []),
    ...(setup.zone === undefined
      ? {}
      : { workspaceProfile: () => json({ data: { ...PROFILE, default_tz: setup.zone } }) }),
    answer: (call) => {
      if (call.method === "PATCH") return setup.patch?.(call);
      if (call.method === "GET" && call.path === `posts/${POST}`) {
        return (setup.detail ?? (() => detailOf([variantRow(CH.short, "Short words")])))();
      }
      if (call.path === `posts/${POST}/schedule`) {
        return setup.schedule?.(call) ?? json({ data: SCHEDULED });
      }
      return undefined;
    },
  });
  const opened = await openApp(`/w/w1/posts/${POST}/edit`, locale);
  await settle();
  return { stub, ...opened };
}

const when = (value: string) => {
  typeInto(byId("schedule-when") as HTMLInputElement, value);
  return settle();
};
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const zoneField = (label = "Post time zone") => combobox(document.body, label);
const pair = () => byId("zone-pair")?.textContent ?? "";

describe("the zone of a post while choosing the time", () => {
  it.each([
    ["en", "Post time zone", "Tokyo", "11:00 Tokyo, 03:00 Berlin", "11:00 Cairo, 10:00 Berlin"],
    ["ar", "المنطقة الزمنية للمنشور", "طوكيو", "11:00 طوكيو، 03:00 برلين", "11:00 القاهرة، 10:00 برلين"],
  ] as const)(
    "%s: offers the zone, shows the pair line, and sends due_tz",
    async (locale, label, city, tokyo, cairo) => {
      // 11:00 in Tokyo is 02:00 UTC, which the real clock passes every day; the picked time must still be ahead.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
      localStorage.setItem("shoutory.zone", "Europe/Berlin");
      const { stub } = await open({}, locale);
      await when("2026-12-01T11:00");
      expect(pair()).toBe(cairo);
      type(zoneField(label), city);
      await click(byText(document.body, '[role="option"]', city));
      await settle();
      expect(pair()).toBe(tokyo);
      await press("schedule-submit");
      const [call] = callsOf(stub, "POST", "/schedule");
      expect(call?.body).toEqual({
        local_due: "2026-12-01T11:00",
        due_tz: "Asia/Tokyo",
        variant_ids: [VARIANT],
      });
    },
  );

  it("writes the pair line in the digits the member chose", async () => {
    localStorage.setItem("shoutory.zone", "Europe/Berlin");
    localStorage.setItem("shoutory.digits", "arab");
    await open({}, "ar");
    await when("2026-12-01T11:00");
    expect(pair()).toBe("١١:٠٠ القاهرة، ١٠:٠٠ برلين");
  });

  it("keeps the line's place and announces it politely, empty when the zones are the same", async () => {
    localStorage.setItem("shoutory.zone", "Africa/Cairo");
    await open();
    await when("2026-12-01T11:00");
    const line = byId("zone-pair");
    expect(line?.getAttribute("aria-live")).toBe("polite");
    expect(line?.textContent).toBe("");
  });
});

describe("what the zone fields depend on", () => {
  it("a failed polyfill load reaches the route error page and never an unhandled rejection", async () => {
    Reflect.deleteProperty(globalThis, "Temporal");
    // A browser without Temporal loads a polyfill: here that import fails, as a lost network would make it.
    vi.doMock("temporal-polyfill/global", () => {
      throw new Error("the polyfill could not load");
    });
    await open();
    expect(document.body.textContent).toContain("This page stopped working");
  });

  it("a workspace zone that only an older name has is kept and shown by its own id", async () => {
    localStorage.setItem("shoutory.zone", "Europe/Berlin");
    const { stub } = await open({ zone: "US/Pacific" });
    expect(zoneField().value).toBe("US/Pacific");
    await when("2026-12-01T11:00");
    expect(pair()).toBe("11:00 US/Pacific, 20:00 Berlin");
    await press("schedule-submit");
    const [call] = callsOf(stub, "POST", "/schedule");
    expect(call?.body).toMatchObject({ due_tz: "US/Pacific" });
  });
});

describe("a time that does not exist, a zone that is refused, and a time that has passed", () => {
  it.each([
    ["en", "Choose 12:00"],
    ["ar", "اختر 12:00"],
  ] as const)("%s: a gap shows the suggested time and a press fills it in", async (locale, hint) => {
    await open(
      {
        schedule: () =>
          refusal("unprocessable_content", 422, {
            reason: "local_time_nonexistent",
            next_valid_local: "2026-12-01T12:00",
          }),
      },
      locale,
    );
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    expect(byId("schedule-gap-hint")?.textContent).toBe(hint);
    await press("schedule-gap-hint");
    expect((byId("schedule-when") as HTMLInputElement).value).toBe("2026-12-01T12:00");
  });

  it.each([
    ["en", "That time zone is not recognised. Pick a zone from the list and try again."],
    ["ar", "هذه المنطقة الزمنية غير معروفة. اختر منطقة من القائمة وحاول مرة أخرى."],
  ] as const)("%s: an unknown zone is said beside the field", async (locale, words) => {
    await open({ schedule: () => refusal("unprocessable_content", 422, { reason: "invalid_zone" }) }, locale);
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    expect(byId("schedule-problem")?.textContent).toContain(words);
  });

  it("a time that has passed in the picked zone says so and sends nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    const { stub } = await open();
    type(zoneField(), "Tokyo");
    await click(byText(document.body, '[role="option"]', "Tokyo"));
    await when("2026-11-28T18:00");
    await press("schedule-submit");
    expect(byId("schedule-problem")?.textContent).toContain("That time has passed");
    expect(callsOf(stub, "POST", "/schedule")).toHaveLength(0);
  });
});

describe("a zone this browser does not know", () => {
  it.each([
    [
      "en",
      "Post time zone",
      "Your browser does not know this time zone, so a time cannot be set in it here. Update the browser, or choose another zone.",
    ],
    [
      "ar",
      "المنطقة الزمنية للمنشور",
      "لا يعرف متصفحك هذه المنطقة الزمنية، لذلك لا يمكن تحديد وقت بها هنا. حدّث المتصفح أو اختر منطقة أخرى.",
    ],
  ] as const)(
    "%s: a time in it is refused beside the field, nothing is sent and the zone stays",
    async (locale, label, words) => {
      forgetZone();
      const { stub } = await open({ zone: UNKNOWN }, locale);
      await when("2026-12-01T11:00");
      expect(byId("schedule-problem")?.textContent).toContain(words);
      expect(zoneField(label).value).not.toBe("");
      await press("schedule-submit");
      expect(callsOf(stub, "POST", "/schedule")).toHaveLength(0);
    },
  );
});

describe("a change to a scheduled post", () => {
  it("restores the wall time, the zone and the fold choice the server stored, not a time derived from the instant", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stub } = await open({
      detail: () =>
        detailOf([variantRow(CH.short, "Short words")], ["schedule", "publish_now", "unschedule"], {
          schedule_state: "scheduled",
          due_at: "2027-11-07T06:30:00.000Z",
          due_tz: "America/New_York",
          local_due: "2027-11-07T01:30",
          due_disambiguation: "later",
          unscheduled_change: true,
        }),
      patch: () => json({ data: { id: POST, version_id: VERSION_2 } }),
    });
    expect((byId("schedule-when") as HTMLInputElement).value).toBe("2027-11-07T01:30");
    typeInto(document.querySelector('[data-testid="composer-base"]') as HTMLTextAreaElement, "Changed words");
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await press("schedule-submit");
    const [call] = callsOf(stub, "POST", "/schedule");
    expect(call?.body).toEqual({
      local_due: "2027-11-07T01:30",
      due_tz: "America/New_York",
      variant_ids: [VARIANT],
      fold: "later",
    });
  });
});
