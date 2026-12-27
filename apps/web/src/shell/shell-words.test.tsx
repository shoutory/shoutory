import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, mount, openApp, stubApi } from "../../test/support/app";
import { ApiError } from "../http/client";
import { ErrorPanel } from "../ui/error-panel";

const asked = vi.hoisted(() => vi.fn());
// The words never arrive, as when their file cannot be fetched.
vi.mock("@shoutory/core/reasons/en", () => {
  asked();
  throw new TypeError("Failed to fetch dynamically imported module");
});

afterEach(closeApp);

describe("the words of a refusal and the shell", () => {
  it("are not asked for by the sign-in page", async () => {
    stubApi({ session: () => new Response("null", { headers: { "content-type": "application/json" } }) });
    const { host } = await openApp("/sign-in");
    expect(host.querySelector('input[type="password"]')).not.toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });

  it("leave the shell open when they cannot be loaded, and a refusal keeps its title", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(asked).toHaveBeenCalled();
    expect(host.querySelector("main")).not.toBeNull();
    closeApp();
    const error = new ApiError("conflict", 409, "req-1", { details: { reason: "post_removed" } });
    const panel = mount(<ErrorPanel what="It did not happen" error={error} />);
    expect(panel.textContent).toContain("It did not happen");
    expect(panel.textContent).toContain("Try again. If it keeps happening, send the reference");
  });
});
