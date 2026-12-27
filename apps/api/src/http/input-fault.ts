import type { z } from "zod";

// What is wrong with a refused input, told without repeating anything the caller chose: the field's path and one rule
// of a closed set.
export const INPUT_RULES = [
  "required",
  "type",
  "too_short",
  "too_long",
  "too_small",
  "too_large",
  "not_allowed",
  "format",
  "unknown_field",
] as const;
type InputRule = (typeof INPUT_RULES)[number];

/** The fields whose keys the caller chooses; a path stops before such a key. */
const CALLER_KEYED: ReadonlySet<PropertyKey> = new Set(["settings", "crop", "cells", "values"]);
const SIZED: ReadonlySet<string> = new Set(["string", "array", "set", "file"]);

function fieldOf(path: readonly PropertyKey[]): string {
  const keyed = path.findIndex((part, at) => CALLER_KEYED.has(part) && typeof path[at + 1] === "string");
  return (keyed === -1 ? path : path.slice(0, keyed + 1)).map(String).join(".") || "input";
}

const isMissing = (input: unknown, path: readonly PropertyKey[]): boolean =>
  path.reduce<unknown>(
    (value, part) =>
      typeof value === "object" && value !== null ? (value as Record<PropertyKey, unknown>)[part] : undefined,
    input,
  ) === undefined;

function ruleOf(issue: z.core.$ZodIssue, input: unknown): InputRule {
  switch (issue.code) {
    case "invalid_type":
    case "invalid_union":
      return isMissing(input, issue.path) ? "required" : "type";
    case "invalid_value":
      return isMissing(input, issue.path) ? "required" : "not_allowed";
    case "too_small":
      return SIZED.has(issue.origin) ? "too_short" : "too_small";
    case "too_big":
      return SIZED.has(issue.origin) ? "too_long" : "too_large";
    case "invalid_format":
      return "format";
    case "unrecognized_keys":
      return "unknown_field";
    default:
      return "not_allowed";
  }
}

/** The first fault of an input. */
export function faultOf(error: z.ZodError, input: unknown) {
  const issue = error.issues[0];
  if (!issue) return undefined;
  return { field: fieldOf(issue.path), rule: ruleOf(issue, input) };
}
