import { describe, expect, it } from "vitest";
import { LINK_REL, tokenize } from "./sanitize.js";

// Post text and comments reach the client page as tokens, never as markup: a token is plain text or a link to an http
// or https address, so the page can render each one without parsing anything.
const text = (value: string) => [{ kind: "text", text: value }];

describe("post text and comments containing script tags, event handlers and javascript: links render as inert text", () => {
  it.each([
    ["a script tag", "<script>alert(1)</script>"],
    ["an event handler", '<img src=x onerror="alert(1)">'],
    ["a javascript: address", "javascript:alert(1)"],
    ["a data: address", "data:text/html,<script>alert(1)</script>"],
    ["an angle bracket and an ampersand", "5 < 6 && 7 > 3 &amp; more"],
    ["a vbscript: address in a link-like phrase", "see vbscript:msgbox(1) now"],
  ])("%s stays literal text", (_title, input) => {
    expect(tokenize(input)).toEqual(text(input));
  });

  it("turns an http or https address into a link token and keeps the text around it", () => {
    expect(tokenize("read https://example.com/a?b=1 or http://example.org now")).toEqual([
      { kind: "text", text: "read " },
      { kind: "link", href: "https://example.com/a?b=1", text: "https://example.com/a?b=1" },
      { kind: "text", text: " or " },
      { kind: "link", href: "http://example.org", text: "http://example.org" },
      { kind: "text", text: " now" },
    ]);
  });

  it("leaves an address of more than 2048 characters as text", () => {
    const long = `https://example.com/${"a".repeat(2100)}`;
    expect(tokenize(long)).toEqual(text(long));
  });

  it("never lets a link carry a character that could end its attribute", () => {
    const tokens = tokenize('go https://example.com/a"onmouseover="alert(1) now');
    for (const token of tokens) {
      if (token.kind === "link") expect(token.href).not.toMatch(/["'<> ]/);
    }
  });

  it("gives every link the same rel", () => {
    expect(LINK_REL).toBe("noopener noreferrer nofollow");
  });
});
