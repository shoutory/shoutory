import { describe, expect, it } from "vitest";
import { z } from "zod";
import { pageBody } from "./envelope.js";

const ITEM = z.object({ id: z.string(), name: z.string() });
const row = (n: number) => ({
  id: `0190a000-0000-7000-8000-00000000000${n}`,
  name: `n${n}`,
  provider_refs: "secret",
});
const seal = (position: { createdAt?: string; id: string }) => `cursor:${position.id}`;
const position = (found: { id: string }) => ({ id: found.id });

describe("the page envelope of a list", () => {
  it("keeps only the fields the item schema names and carries no cursor on a short page", () => {
    const body = pageBody(ITEM, [row(1), row(2)], 3, position, seal);
    expect(body).toEqual({
      data: [
        { id: row(1).id, name: "n1" },
        { id: row(2).id, name: "n2" },
      ],
      meta: { next_cursor: null },
    });
  });

  it("seals the position of the last row as the cursor of a full page", () => {
    expect(pageBody(ITEM, [row(1), row(2)], 2, position, seal).meta).toEqual({
      next_cursor: `cursor:${row(2).id}`,
    });
  });
});
