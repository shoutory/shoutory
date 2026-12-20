import { EnvKeyProvider } from "@shoutory/core/keys";
import { describe, expect, it } from "vitest";
import { Refusal } from "../../errors/refusal.js";
import { createCursorCodec } from "./pagination.js";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 9, 12, 0, 0);
const KEY_ONE = Buffer.alloc(32, 1).toString("base64");
const KEY_TWO = Buffer.alloc(32, 2).toString("base64");
const KEY_OTHER_ONE = Buffer.alloc(32, 3).toString("base64");

const ring = (active: string, loaded: Record<string, string>) =>
  new EnvKeyProvider({
    SHOUTORY_ACTIVE_KEY_ID: active,
    ...Object.fromEntries(
      Object.entries(loaded).map(([id, key]) => [`SHOUTORY_KEK_${id.toUpperCase()}`, key]),
    ),
  });

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const WORKSPACE = "019a0000-0000-7000-8000-0000000000a1";
const OTHER_WORKSPACE = "019a0000-0000-7000-8000-0000000000b2";
const ROUTE = "/api/v1/workspaces/{workspace_id}/fixture/rows";
const OTHER_ROUTE = "/api/v1/workspaces/{workspace_id}/fixture/other";
const POSITION = { createdAt: "2026-12-09T11:59:59.123456Z", id: "019a0000-0000-7000-8000-0000000000c3" };

let clock = START;
const codecOn = (keys: EnvKeyProvider) => createCursorCodec({ keys, now: () => clock });
const bound = { workspaceId: WORKSPACE, route: ROUTE };

function refusedWith(run: () => unknown): Refusal {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Refusal);
    return error as Refusal;
  }
  throw new Error("the cursor was accepted");
}

describe("the signed list cursor", () => {
  it("opens to the position it was sealed with", () => {
    clock = START;
    const codec = codecOn(ring("k1", { k1: KEY_ONE }));
    expect(codec.open(codec.seal(bound, POSITION), bound)).toEqual(POSITION);
  });

  it("opens a position that has only an id, as the list of an id-ordered table gives", () => {
    clock = START;
    const codec = codecOn(ring("k1", { k1: KEY_ONE }));
    const idOnly = { id: POSITION.id };
    expect(codec.open(codec.seal(bound, idOnly), bound)).toEqual(idOnly);
  });

  it("refuses a cursor with any one character changed, wherever it is (tamper)", () => {
    clock = START;
    const codec = codecOn(ring("k1", { k1: KEY_ONE }));
    const cursor = codec.seal(bound, POSITION);
    const accepted: string[] = [];
    // Every position, last one included, with every other character a cursor is written in: the last character of a
    // signature carries bits a lenient decoder ignores.
    for (let at = 0; at < cursor.length; at++) {
      for (const other of BASE64URL) {
        if (other === cursor[at]) continue;
        const forged = `${cursor.slice(0, at)}${other}${cursor.slice(at + 1)}`;
        try {
          codec.open(forged, bound);
          accepted.push(`${at}:${other}`);
        } catch (error) {
          expect(error).toBeInstanceOf(Refusal);
        }
      }
    }
    expect(accepted).toEqual([]);
  });

  it.each([
    ["another workspace", { workspaceId: OTHER_WORKSPACE, route: ROUTE }],
    ["another route", { workspaceId: WORKSPACE, route: OTHER_ROUTE }],
  ])("refuses a cursor opened for %s with the one validation refusal", (_name, other) => {
    clock = START;
    const codec = codecOn(ring("k1", { k1: KEY_ONE }));
    const refusal = refusedWith(() => codec.open(codec.seal(bound, POSITION), other));
    expect(refusal.code).toBe("validation_failed");
  });

  it.each([
    ["one hour in", HOUR, true],
    ["23 hours in", 23 * HOUR, true],
    ["24 hours and one second in", 24 * HOUR + 1000, false],
  ])("a cursor read %s is read: %s", (_name, later, accepted) => {
    clock = START;
    const codec = codecOn(ring("k1", { k1: KEY_ONE }));
    const cursor = codec.seal(bound, POSITION);
    clock = START + later;
    if (accepted) expect(codec.open(cursor, bound)).toEqual(POSITION);
    else expect(refusedWith(() => codec.open(cursor, bound)).code).toBe("validation_failed");
  });
});

describe("the signed list cursor across a key rotation", () => {
  it("reads a cursor signed with the previous key while the key is still loaded, and signs new ones with the active key", () => {
    clock = START;
    const before = codecOn(ring("k1", { k1: KEY_ONE }));
    const old = before.seal(bound, POSITION);
    const rotated = ring("k2", { k1: KEY_ONE, k2: KEY_TWO });
    const after = codecOn(rotated);
    expect(after.open(old, bound)).toEqual(POSITION);
    const fresh = after.seal(bound, POSITION);
    expect(codecOn(ring("k2", { k2: KEY_TWO })).open(fresh, bound)).toEqual(POSITION);
  });

  it.each([
    ["the key was dropped", ring("k2", { k2: KEY_TWO })],
    ["the key id now holds other material", ring("k2", { k1: KEY_OTHER_ONE, k2: KEY_TWO })],
  ])("refuses a cursor of the previous key when %s", (_name, keys) => {
    clock = START;
    const old = codecOn(ring("k1", { k1: KEY_ONE })).seal(bound, POSITION);
    expect(refusedWith(() => codecOn(keys).open(old, bound)).code).toBe("validation_failed");
  });

  it.each(["", "x", "not.a.cursor", "....", "A".repeat(4096)])(
    "refuses the malformed cursor %j without throwing anything but the validation refusal",
    (cursor) => {
      const codec = codecOn(ring("k1", { k1: KEY_ONE }));
      expect(refusedWith(() => codec.open(cursor, bound)).code).toBe("validation_failed");
    },
  );
});
