import { describe, expect, it } from "vitest";
import { z } from "zod";
import { faultOf } from "./input-fault.js";

const CANARY = "canary-chosen-by-caller-2";
const shape = z.strictObject({
  at: z.string().max(3).optional(),
  count: z.number().min(2).max(5).optional(),
  kind: z.enum(["a", "b"]).optional(),
  cells: z.record(z.string(), z.string()).optional(),
  settings: z.array(z.strictObject({ channel: z.string() })).optional(),
});

const fault = (input: unknown) => {
  const parsed = shape.safeParse(input);
  return parsed.success ? undefined : faultOf(parsed.error, input);
};

describe("the first fault of an input", () => {
  it.each([
    [{ at: "long text" }, "at", "too_long"],
    [{ count: 1 }, "count", "too_small"],
    [{ count: 6 }, "count", "too_large"],
    [{ kind: "c" }, "kind", "not_allowed"],
    [{ settings: [{}] }, "settings.0.channel", "required"],
    // The path stops before a key the caller chose, and never holds it.
    [{ cells: { [CANARY]: 1 } }, "cells", "type"],
    [{ [CANARY]: 1 }, "input", "unknown_field"],
  ])("of %j", (input, field, rule) => {
    expect(fault(input)).toEqual({ field, rule });
  });
});
