import { describe, expect, it } from "vitest";
import { redirectAllowed } from "./provider.js";

const WEB = "https://client.example.test/callback";
const NATIVE = "http://127.0.0.1/callback";

describe("the redirect address rule", () => {
  // The third argument is the library's own match: exact, or a registered native loopback address on another port.
  it.each([
    ["the registered address", WEB, [WEB], true, true],
    ["a loopback address on another port", "http://127.0.0.1:53211/callback", [NATIVE], true, true],
    [
      "an IPv6 loopback address on another port",
      "http://[::1]:53211/callback",
      ["http://[::1]/callback"],
      true,
      true,
    ],
    [
      "a name that resolves to loopback",
      "http://localhost:53211/callback",
      ["http://localhost/callback"],
      true,
      false,
    ],
    ["a fragment", `${WEB}#frag`, [WEB], true, false],
    ["an address the library did not match", "https://evil.example.test/callback", [WEB], false, false],
    [
      "a non-loopback host the library let through",
      "https://other.example.test/callback",
      [WEB],
      true,
      false,
    ],
  ])("%s", (_name, asked, registered, builtIn, expected) => {
    expect(redirectAllowed(asked, registered, builtIn)).toBe(expected);
  });
});
