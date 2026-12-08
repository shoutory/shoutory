import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, mount } from "../../test/support/app";
import type { Loaded } from "../account/use-load";
import { ApiError } from "../http/client";
import { Listed } from "./member-actions";

afterEach(closeApp);

function show(state: Loaded<string>, reload = vi.fn()) {
  vi.useFakeTimers();
  const host = mount(
    <Listed state={state} reload={reload} shape="table" reserve="min-h-56">
      {(data) => <p data-testid="rows">{data}</p>}
    </Listed>,
  );
  const region = () => host.querySelector('[role="status"]') as HTMLElement;
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  return { host, region, advance, reload };
}

describe("Listed while its list loads", () => {
  it("cuts its blocks to the reserve it was given, and at 10 s offers Retry that reads the list again", () => {
    const { region, advance, reload } = show({ status: "loading" });
    advance(10_000);
    expect((region().lastElementChild as HTMLElement).classList.contains("overflow-hidden")).toBe(true);
    const retry = region().querySelector("button") as HTMLButtonElement;
    expect(retry.textContent).toBe("Retry");
    act(() => retry.click());
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each([
    ["ready", { status: "done", data: "the rows" } as Loaded<string>, '[data-testid="rows"]'],
    [
      "failed",
      { status: "failed", error: new ApiError("internal_error", 500, "r") } as Loaded<string>,
      '[role="alert"]',
    ],
  ])("when %s it shows the answer and no skeleton", (_name, state, selector) => {
    const { host, advance } = show(state);
    advance(10_000);
    expect(host.querySelector(selector)).not.toBeNull();
    expect(host.querySelector('[role="status"][aria-busy="true"]')).toBeNull();
  });
});
