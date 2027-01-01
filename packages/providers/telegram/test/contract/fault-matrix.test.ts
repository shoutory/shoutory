import { SealedSecret } from "@shoutory/core/crypto";
import type { AdapterContext } from "@shoutory/provider-sdk/adapter";
import {
  type FaultRow,
  faultMatrixRows,
  type MatrixHarness,
} from "@shoutory/provider-sdk/conformance/fault-matrix";
import { throughTransport } from "@shoutory/provider-sdk/conformance/run";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTelegramAdapter } from "../../src/adapter.js";
import { telegramManifest } from "../../src/manifest.js";
import { startTelegramSimulator, type TelegramSimulator } from "../../src/simulator.js";

// The documented refusals the matrix plays on a send: a chat the bot cannot find, text Telegram refuses as too long, and
// a token Telegram answers 401 for (core.telegram.org/bots/api, read 2026-11-27).
const rows = faultMatrixRows({
  manifest: telegramManifest,
  badRequestCodes: ["chat not found", "message is too long", "not enough rights to send text messages"],
  revokedCode: "Unauthorized",
  filesInCommit: true,
});

const CHAT = "-1001234567890";
const now = () => new Date("2026-11-27T00:00:00Z");

const HOUR = 3_600_000;

let sim: TelegramSimulator;
let waited = 0;
beforeEach(async () => {
  waited = 0;
  sim = await startTelegramSimulator({ now: () => new Date(now().getTime() + waited) });
});
afterEach(async () => {
  const unused = sim.faults.pending();
  await sim.close();
  expect(unused, "a fault was armed and no request used it").toBe(0);
});

// The adapter talks to api.telegram.org; the harness points that host at the simulator and keeps the path, which holds
// the token.
function harness(): MatrixHarness {
  const adapter = createTelegramAdapter();
  const account = { accessToken: new SealedSecret(sim.issueToken()), providerAccountId: CHAT };
  const send: typeof fetch = (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    return fetch(new URL(`${url.pathname}${url.search}`, sim.url), init);
  };
  const context: AdapterContext = { fetch: throughTransport(send), now };
  return {
    adapter: {
      ...adapter,
      commit: (given, input) => adapter.commit(given, { ...input, account }),
      delete: (given, post) => adapter.delete(given, { ...post, account }),
      edit: (given, post, input) => {
        if (!adapter.edit) throw new Error("the adapter has no edit");
        return adapter.edit(given, { ...post, account }, input);
      },
    },
    context,
    arm: sim.arm,
    effects: () => sim.effects(),
    settle: () => sim.settle(),
    stored: sim.stored,
    requestCount: () => sim.requests.length,
  };
}

describe("the Telegram simulator answers what a health check reads", () => {
  it.each([
    ["an administrator of a group the bot never saw", -1002, undefined, { ok: true, health: "ok" }],
    ["a plain member of a channel", -1001, { status: "member" }, { ok: false, errorClass: "permanent" }],
  ])("%s", async (_name, chatId, member, answer) => {
    sim.say({ id: -1001, type: "channel", title: "News" }, "hello");
    if (member) sim.setMember(chatId, member);
    const { context } = { context: harness().context };
    const result = await createTelegramAdapter().inspect(context, {
      accessToken: new SealedSecret(sim.issueToken()),
      providerAccountId: String(chatId),
    });
    expect(result).toMatchObject(answer);
  });
});

describe("files reach the Telegram simulator through the production transport", () => {
  const PNG = new Uint8Array([137, 80, 78, 71]);
  it.each([
    ["one photo", 1, /^p:\d+$/],
    ["an album", 3, /^a:\d+,\d+,\d+$/],
  ])("%s is sent once and stored", async (_name, count, externalId) => {
    const { context } = harness();
    const media = {
      items: Array.from({ length: count }, () => ({ mime: "image/png", size: PNG.length, altText: null })),
      read: async () => ({ bytes: PNG, altText: null }),
    };
    const result = await createTelegramAdapter().commit(
      { ...context, media },
      {
        idempotencyKey: "files-1",
        text: "a caption",
        account: { accessToken: new SealedSecret(sim.issueToken()), providerAccountId: CHAT },
      },
    );
    expect(result).toMatchObject({ ok: true, effect: "confirmed" });
    expect(result.externalId).toMatch(externalId);
    expect(sim.stored()).toEqual([{ externalId: result.externalId, text: "a caption" }]);
  });
});

describe("the Telegram simulator answers a delete as a real bot was answered", () => {
  const done = { ok: true, effect: "confirmed" };
  const refused = { ok: false, effect: "none", providerCode: "action_refused" };
  it.each([
    ["a post 47 hours old is deleted", 47, done, 0],
    ["a post older than 48 hours is refused and kept", 49, refused, 1],
  ])("%s", async (_name, hours, answer, kept) => {
    const { adapter, context } = harness();
    const account = { accessToken: new SealedSecret("unused"), providerAccountId: CHAT };
    const sent = await adapter.commit(context, { idempotencyKey: "old-1", text: "hello", account });
    waited = hours * HOUR;
    const result = await adapter.delete(context, { externalId: sent.externalId ?? "", account });
    expect(result).toMatchObject(answer);
    expect(sim.stored()).toHaveLength(kept);
  });

  it("a post already gone is a delete that is done", async () => {
    const { adapter, context } = harness();
    const account = { accessToken: new SealedSecret("unused"), providerAccountId: CHAT };
    const sent = await adapter.commit(context, { idempotencyKey: "gone-1", text: "hello", account });
    const post = { externalId: sent.externalId ?? "", account };
    expect(await adapter.delete(context, post)).toMatchObject(done);
    expect(await adapter.delete(context, post)).toMatchObject({ ok: true, effect: "none" });
  });
});

describe("the Telegram provider passes the fault matrix", () => {
  it("declares a manifest the schema accepts, with files, replies, edit and delete and no read-back", () => {
    expect(manifestSchema.parse(telegramManifest)).toMatchObject({
      capabilities: ["text", "image", "video", "edit", "delete", "thread", "first_comment"],
      readBackMode: "E",
    });
  });

  it.each(rows.map((row): [string, FaultRow] => [row.id, row]))("row %s", async (_id, row) => {
    await row.run(harness());
  });
});
