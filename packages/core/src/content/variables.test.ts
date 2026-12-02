import { describe, expect, it } from "vitest";
import { resolveVariables, unresolvedVariables } from "./variables.js";

describe("unresolvedVariables", () => {
  it.each([
    ["a plain token", "Hello {{name}}", ["name"]],
    ["spaces inside the braces", "Hello {{ name }}", ["name"]],
    ["extra braces around a token", "{{{name}}}", ["name"]],
    ["a mention token is not a variable", "Hi {{mention:alice}}", []],
    ["a name with a capital or a leading digit", "{{Name}} {{1st}}", []],
    ["a name over 32 characters", `{{a${"b".repeat(32)}}}`, []],
    ["Arabic text around tokens", "مرحبا {{name}} في {{shop_2}}!", ["name", "shop_2"]],
    ["each name once, in order of first use", "{{b}} {{a}} {{b}}", ["b", "a"]],
    ["an unclosed token", "{{name", []],
  ])("%s", (_case, text, names) => {
    expect(unresolvedVariables(text)).toEqual(names);
  });
});

describe("resolveVariables", () => {
  it.each([
    ["replaces a defined name", "Hi {{name}}", { name: "Sara" }, "Hi Sara"],
    ["leaves an undefined name", "Hi {{name}} {{shop}}", { name: "Sara" }, "Hi Sara {{shop}}"],
    ["writes a value with dollar signs as it is", "{{price}}", { price: "$& $1" }, "$& $1"],
    ["does not look names up on the prototype", "{{constructor}}", {}, "{{constructor}}"],
    ["leaves a mention token", "{{mention:alice}} {{name}}", { name: "Sara" }, "{{mention:alice}} Sara"],
    ["does not resolve inside a value", "{{a}}", { a: "{{b}}", b: "x" }, "{{b}}"],
  ])("%s", (_case, text, values, expected) => {
    expect(resolveVariables(text, values)).toBe(expected);
  });
});
