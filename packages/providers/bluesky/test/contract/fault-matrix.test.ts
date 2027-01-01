import { faultMatrixRows, type MatrixHarness } from "@shoutory/provider-sdk/conformance/fault-matrix";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { afterEach, describe, expect, it } from "vitest";
import { createBlueskyAdapter } from "../../src/adapter.js";
import { blueskyManifest } from "../../src/manifest.js";
import type { BlueskySimulator } from "../../src/simulator.js";
import { accountOf, makeKeys, network } from "../support/network.js";

// The harness hands the adapter the account the way the worker does. The PDS answers a bad request with `InvalidRequest`
// and a token it no longer takes with `ExpiredToken` (the lexicon error names of com.atproto.repo.createRecord, read
// 2026-11-27); DPoP nonces are played in the unit rows, so the simulator takes proofs without one here.
const rows = faultMatrixRows({
  manifest: blueskyManifest,
  badRequestCodes: ["InvalidRequest"],
  revokedCode: "ExpiredToken",
  uploads: true,
});

const SMALL = {
  image: { mime: "image/png", bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) },
  video: { mime: "video/mp4", bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]) },
};

let sim: BlueskySimulator | undefined;
afterEach(() => {
  expect(sim?.faults.pending() ?? 0, "a fault was armed and no request used it").toBe(0);
});

async function harness(): Promise<MatrixHarness> {
  const net = await network({ nonces: false });
  sim = net.sim;
  const adapter = createBlueskyAdapter();
  const account = accountOf(makeKeys());
  // An upload fault is armed once the kind of file is known: an image and a video go to different calls.
  let fault: Parameters<MatrixHarness["arm"]>[1] | undefined;
  return {
    adapter: {
      ...adapter,
      commit: (given, input) => adapter.commit(given, { ...input, account }),
      readBack: (given, post) => adapter.readBack(given, { ...post, account }),
      delete: (given, post) => adapter.delete(given, { ...post, account }),
    },
    context: net.context,
    upload: (kind, given) => {
      if (fault !== undefined) net.sim.arm(kind === "video" ? "uploadVideo" : "upload", fault);
      fault = undefined;
      const { mime, bytes } = SMALL[kind];
      const media = {
        items: [{ mime, size: bytes.length, altText: "matrix alt", durationMs: 1000 }],
        read: async () => ({ bytes, altText: "matrix alt" }),
      };
      return adapter.prepare(
        { ...given, media },
        { idempotencyKey: "matrix-upload", text: "t", account, mediaIds: [] },
      );
    },
    arm: (operation, given) => {
      if (operation === "upload") fault = given;
      else net.sim.arm(operation, given);
    },
    effects: () => net.sim.effects(),
    settle: () => net.sim.settle(),
    stored: net.sim.stored,
    requestCount: () => net.sim.requests.filter((request) => request.method !== "GET").length,
  };
}

// A real PDS answers a second write of one key with 500 and keeps the one record: the 500 is an unknown outcome, and
// reading the key back names the record.
describe("a second write of one record key", () => {
  it("is answered as unknown, and the key read back names the one record", async () => {
    const net = await network({ nonces: false, duplicateRkey: "error" });
    sim = net.sim;
    const adapter = createBlueskyAdapter();
    const account = accountOf(makeKeys());
    const post = { idempotencyKey: "one-key", text: "t", account };
    const first = await adapter.commit(net.context, post);
    const second = await adapter.commit(net.context, post);
    expect(second).toMatchObject({ ok: false, effect: "possible" });
    const read = await adapter.readBack(net.context, { idempotencyKey: "one-key", account });
    expect(read).toMatchObject({ ok: true, externalId: first.externalId });
    expect(net.sim.effects()).toBe(1);
  });
});

describe("the Bluesky provider passes the fault matrix", () => {
  it("declares a manifest the schema accepts, with text, media, thread, first comment, delete and refresh", () => {
    expect(manifestSchema.parse(blueskyManifest)).toMatchObject({
      capabilities: ["text", "image", "video", "thread", "first_comment", "delete", "refresh", "link_card"],
      followUpRoles: ["thread_reply", "first_comment"],
    });
  });

  it.each(rows.map((row) => [row.id, row] as const))("%s", async (_id, row) => {
    await row.run(await harness());
  });
});
