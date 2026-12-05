import { describe, expect, it } from "vitest";
import { BOARD_COLUMNS, COLUMN_STATUSES, POST_STATUSES } from "./columns.js";

describe("the board columns", () => {
  it.each(POST_STATUSES)("the status %s is in exactly one column, or is archived", (status) => {
    const holding = BOARD_COLUMNS.filter((column) => COLUMN_STATUSES[column].includes(status));
    expect(holding).toHaveLength(status === "archived" ? 0 : 1);
  });
});
