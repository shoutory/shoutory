import { describe, expect, it } from "vitest";
import { ApiError } from "../../../http/client";
import { settleDrop } from "./settle-drop";

const refused = (reason: string, details: Record<string, string> = {}) =>
  new ApiError("conflict", 409, "request-1", { details: { reason, ...details } });

describe("what becomes of a drop once the server has answered", () => {
  it("is moved when the server accepts it", async () => {
    expect(await settleDrop(() => Promise.resolve(), { local: "2099-01-01T10:00", zone: "UTC" })).toEqual({
      kind: "moved",
    });
  });

  it.each([
    [
      "a time that does not exist",
      "local_time_nonexistent",
      { next_valid_local: "2099-03-29T03:00" },
      "2099-03-29T03:00",
    ],
    ["a time that happens twice", "local_time_ambiguous", {}, null],
    ["a move that would make the post wait for approval", "approval_reset_needs_confirm", {}, null],
  ])("asks for a pick again for %s, with the dropped time", async (_name, reason, details, next) => {
    const outcome = await settleDrop(() => Promise.reject(refused(reason, details)), {
      local: "2099-03-29T02:30",
      zone: "Europe/Berlin",
    });
    expect(outcome).toEqual({ kind: "pick", reason, local: "2099-03-29T02:30", zone: "Europe/Berlin", next });
  });

  it("is refused with the server's own answer for any other reason, and nothing is picked again", async () => {
    const error = refused("post_in_flight");
    expect(await settleDrop(() => Promise.reject(error), { local: "2099-01-01T10:00", zone: "UTC" })).toEqual(
      {
        kind: "refused",
        error,
      },
    );
  });

  it("lets any other failure through", async () => {
    await expect(
      settleDrop(() => Promise.reject(new Error("offline")), { local: "2099-01-01T10:00", zone: "UTC" }),
    ).rejects.toThrow("offline");
  });
});
