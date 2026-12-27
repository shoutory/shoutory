import { act } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, json, mount, settle, stubApi } from "../../test/support/app";
import { ApiError } from "../http/client";
import { ErrorPanel } from "./error-panel";

afterEach(closeApp);

function render(error: ApiError, onRetry?: () => void) {
  return mount(
    <ErrorPanel
      what="We could not load your workspaces"
      meaning="Nothing was changed."
      error={error}
      {...(onRetry ? { onRetry } : {})}
    />,
  );
}

const button = (host: Element, text: string) =>
  [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === text);

describe("ErrorPanel", () => {
  it("names what happened and what it means, as an alert, and keeps the request id behind Details", () => {
    const host = render(new ApiError("internal_error", 500, "req-42"), vi.fn());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("We could not load your workspaces");
    // The browser pictures look for a panel by this mark.
    expect(host.querySelector('[data-error-panel][role="alert"]')).not.toBeNull();
    expect(host.textContent).toContain("Nothing was changed.");
    expect(host.querySelector("details summary")?.textContent).toBe("Details");
    expect(host.querySelector("details")?.textContent).toContain("req-42");
    expect(host.textContent).not.toMatch(/api call failed|\b500\b/);
  });

  it.each([
    ["a network failure", new ApiError("network", 0), true],
    ["a 503", new ApiError("service_unavailable", 503, "r"), true],
    ["a 500", new ApiError("internal_error", 500, "r"), true],
    ["a 403", new ApiError("forbidden", 403, "r"), false],
    ["a 404", new ApiError("not_found", 404, "r"), false],
    ["a refused input", new ApiError("validation_failed", 400, "r"), false],
  ])("offers Retry for %s only when it can help", (_name, error, retryable) => {
    const onRetry = vi.fn();
    const host = render(error, onRetry);
    expect(button(host, "Retry") !== undefined).toBe(retryable);
    if (retryable) {
      act(() => button(host, "Retry")?.click());
      expect(onRetry).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ["without an error, no request id", undefined],
    ["with an error, the request id beside it", new ApiError("internal_error", 500, "req-42")],
  ])("shows a detail node in the one Details %s", (_name, error) => {
    const host = mount(
      <ErrorPanel
        what="We could not connect"
        meaning="Nothing was changed."
        detail={<span data-testid="detail">the provider said so</span>}
        {...(error ? { error } : {})}
      />,
    );
    expect(host.querySelectorAll("details")).toHaveLength(1);
    expect(host.querySelector("details [data-testid='detail']")?.textContent).toBe("the provider said so");
    expect(host.querySelector("details")?.textContent?.includes("req-42")).toBe(error !== undefined);
  });

  it("copies the request id with its own button", () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText }, languages: ["en"] });
    const host = render(new ApiError("internal_error", 500, "req-42"));
    act(() => button(host, "Copy")?.click());
    expect(writeText).toHaveBeenCalledWith("req-42");
  });
});

describe("ErrorPanel on a server with no mail", () => {
  const noMail = new ApiError("conflict", 409, "r", { details: { reason: "mail_not_set_up" } });

  it("says mail is not set up, and what to do, in place of the caller's own words", () => {
    const host = mount(<ErrorPanel operator what="Not sent" meaning="Nothing was changed." error={noMail} />);
    expect(host.textContent).toContain("Mail is not set up");
    expect(host.textContent).toContain("shoutory admin link --email");
    expect(host.textContent).not.toContain("Not sent");
  });

  it("tells a client of the portal or a signed-in member to ask, with no server command", () => {
    const host = render(noMail);
    expect(host.textContent).toContain("Ask the person who runs this server");
    expect(host.textContent).not.toContain("shoutory admin link");
  });

  it.each([
    ["an instance admin", true, /shoutory admin link --email/],
    ["anyone else", false, /person who runs this server/],
  ])("tells %s with no password and no mail what to do", async (_name, admin, words) => {
    stubApi({
      signUpMode: () => json({ data: { open: false, admin: true, mail: false } }),
      admin: () => json({ data: { admin } }),
    });
    const host = mount(
      <MemoryRouter>
        <ErrorPanel
          what="Not done"
          meaning="Nothing was changed."
          error={new ApiError("step_up_required", 403, "r", { details: { method: "none" } })}
        />
      </MemoryRouter>,
    );
    await settle();
    expect(host.textContent).toMatch(words);
    expect(host.querySelector('a[href="/forgot"]')).toBeNull();
  });
});
