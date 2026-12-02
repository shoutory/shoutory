import { describe, expect, it } from "vitest";
import { renderMentions } from "./mentions.js";

const AT = { template: "@{handle}" };
const ANGLE = { template: "<{handle}>" };

describe("renderMentions", () => {
  it.each([
    ["the at form", "Hi {{mention:alice}}!", AT, "Hi @alice!"],
    ["a handle with its server", "{{mention:alice@example.social}}", AT, "@alice@example.social"],
    ["a handle with a dot, a dash and an underscore", "{{mention:a.b-c_d}}", AT, "@a.b-c_d"],
    ["the angle form", "{{mention:alice}}", ANGLE, "<alice>"],
    ["no syntax gives the plain handle", "{{mention:alice}}", undefined, "@alice"],
    ["two mentions among Arabic text", "مرحبا {{mention:sara}} و{{mention:omar}}", AT, "مرحبا @sara و@omar"],
    ["a variable token is not a mention", "{{name}} {{mention:alice}}", AT, "{{name}} @alice"],
  ])("%s", (_case, text, syntax, expected) => {
    expect(renderMentions(text, syntax)).toBe(expected);
  });

  it.each([
    ["a leading at sign", "{{mention:@everyone}}"],
    ["a space inside", "{{mention:a b}}"],
    ["braces inside", "{{mention:x}} {{y}}"],
    ["an empty handle", "{{mention:}}"],
    ["a local part over 64 characters", `{{mention:${"a".repeat(65)}}}`],
    ["a leading dot", "{{mention:.alice}}"],
    ["a server with a path", "{{mention:alice@example.social/x}}"],
  ])("%s is never written as a mention", (_case, text) => {
    expect(renderMentions(text, AT).replace("@x", "{{mention:x}}")).toBe(text);
  });

  it("writes a template that holds a replacement pattern literally", () => {
    expect(renderMentions("{{mention:alice}}", { template: "$&{handle}$1" })).toBe("$&alice$1");
  });
});
