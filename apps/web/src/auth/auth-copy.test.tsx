import { afterEach, describe, expect, it } from "vitest";
import { closeApp, mount } from "../../test/support/app";
import { ApiError } from "../http/client";
import { authCopy, type Screen } from "./auth-copy";

afterEach(closeApp);

const RELOAD = "Reload and check before you try again.";
const SIGN_IN = "Try signing in before you use the link again.";

// [the screen, the title it has when the change was refused, what it says to do when the outcome is unknown]
const SCREENS: [Screen, string, string][] = [
  ["sign-in", "We could not sign you in", RELOAD],
  ["challenge", "We could not check the code", RELOAD],
  ["step-up", "We could not confirm your password", RELOAD],
  ["step-up-code", "We could not check the code", RELOAD],
  ["sign-up", "We could not create your account", RELOAD],
  ["reset", "We could not set your new password", SIGN_IN],
  ["link", "We could not complete that", RELOAD],
  ["admin-link", "We could not complete that", SIGN_IN],
];

describe("the words for a change whose outcome is unknown", () => {
  it.each(SCREENS)("on %s do not say that it failed", (screen, failed, next) => {
    const words = authCopy(screen, new ApiError("internal_error", 500));
    const host = mount(
      <>
        <h2>{words.what}</h2>
        <p>{words.meaning}</p>
      </>,
    );
    expect(host.querySelector("h2")?.textContent).toBe("We could not confirm whether this was done");
    expect(host.textContent).not.toContain(failed);
    expect(host.querySelector("p")?.textContent).toContain(next);
  });
});
