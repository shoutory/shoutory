import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, mount, settle } from "../../../test/support/app";

const spy = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@shoutory/core/time/rrule", async (original) => {
  const real = await original<typeof import("@shoutory/core/time/rrule")>();
  return {
    ...real,
    nextOccurrences: (...args: Parameters<typeof real.nextOccurrences>) => {
      spy.calls += 1;
      return real.nextOccurrences(...args);
    },
  };
});

import { Preview } from "./recurrence-preview";

afterEach(() => {
  closeApp();
  spy.calls = 0;
});

// A form that rerenders for a field the preview does not read (the name) must not work the dates out again.
function Form() {
  const [name, setName] = useState("a");
  const [time, setTime] = useState("09:00");
  return (
    <>
      <button type="button" data-testid="rename" onClick={() => setName(`${name}b`)} />
      <button type="button" data-testid="retime" onClick={() => setTime("10:00")} />
      <Preview rule={{ rule: "FREQ=DAILY", startsOn: "2027-03-01", time, tz: "Europe/Berlin" }} />
    </>
  );
}

describe("the preview of a rule", () => {
  it("is worked out again only when a field it reads changes", async () => {
    mount(<Form />);
    await settle();
    const first = spy.calls;
    expect(first).toBeGreaterThan(0);
    await click(document.querySelector('[data-testid="rename"]') as HTMLElement);
    await settle();
    expect(spy.calls).toBe(first);
    await click(document.querySelector('[data-testid="retime"]') as HTMLElement);
    await settle();
    expect(spy.calls).toBeGreaterThan(first);
  });
});
