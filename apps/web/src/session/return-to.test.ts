import { describe, expect, it } from "vitest";
import { authorizeReturnOf, safeReturnTo } from "./return-to";

describe("the return-to value", () => {
  it.each([
    ["an absolute URL", "https://evil.example.test/x"],
    ["a protocol-relative URL", "//evil.example.test/x"],
    ["a backslash form", "/\\evil.example.test/x"],
    ["a leading double backslash", "\\\\evil.example.test"],
    ["an encoded slash pair", "/%2f%2fevil.example.test"],
    ["an encoded backslash", "/%5cevil.example.test"],
    ["one encoded slash at the start", "/%2f"],
    ["an encoded slash in the path before a query", "/posts%2Fall?view=week"],
    ["a tab inside the slashes", "/\t/evil.example.test"],
    ["a script URL", "javascript:alert(1)"],
    ["a path with no leading slash", "evil.example.test"],
    ["an empty value", ""],
  ])("refuses %s and falls back to the start page", (_name, value) => {
    expect(safeReturnTo(value)).toBe("/");
  });

  it("keeps a same-origin path with its query and fragment", () => {
    expect(safeReturnTo("/calendar/2026-11?view=week#top")).toBe("/calendar/2026-11?view=week#top");
  });

  it.each([
    ["in the query", "/posts?q=a%2Fb"],
    ["in the fragment", "/calendar/2026-11#day%5C1"],
  ])("keeps a path with an encoded separator %s", (_name, value) => {
    expect(safeReturnTo(value)).toBe(value);
  });

  it("keeps the server's authorize address with its encoded callback, and no other path with an encoded slash", () => {
    const authorize =
      "/api/auth/oauth2/authorize?client_id=a&redirect_uri=https%3A%2F%2Fc.example.test%2Fcb&sig=s";
    expect(safeReturnTo(authorize)).toBe(authorize);
    expect(safeReturnTo("/api/auth/other?redirect_uri=https%3A%2F%2Fc.example.test%2Fcb")).toBe("/");
  });

  it("keeps the authorize prefix only with a signature, so an unsigned address is no exception", () => {
    expect(
      safeReturnTo("/api/auth/oauth2/authorize?client_id=a&redirect_uri=https%3A%2F%2Fc.example.test"),
    ).toBe("/");
  });

  it("builds the authorize return only from a request that carries a client and a signature", () => {
    expect(authorizeReturnOf("?client_id=a&sig=s")).toBe("/api/auth/oauth2/authorize?client_id=a&sig=s");
    expect(authorizeReturnOf("?client_id=a")).toBeNull();
    expect(authorizeReturnOf("?sig=s")).toBeNull();
  });

  it("treats a missing value as the start page", () => {
    expect(safeReturnTo(null)).toBe("/");
  });
});
