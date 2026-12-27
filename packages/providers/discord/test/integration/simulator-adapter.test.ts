import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDiscordAdapter } from "../../src/adapter.js";
import { type DiscordSimulator, startDiscordSimulator } from "../../src/simulator.js";
import { accountOf, recorder } from "../support/webhook.js";

let sim: DiscordSimulator;
beforeAll(async () => {
  sim = await startDiscordSimulator();
});
afterAll(() => sim.close());

const adapter = createDiscordAdapter();

describe("a send with an embed against the simulator", () => {
  const send = (text: string, settings: Record<string, string>) =>
    adapter.commit(recorder(sim).context, {
      idempotencyKey: "embed-sim-1",
      text,
      settings,
      account: accountOf(sim.urlFor()),
    });

  it("takes a message that is an embed alone", async () => {
    sim.reset();
    expect(await send("", { embed_title: "Release" })).toMatchObject({ ok: true });
    expect(sim.embeds()).toEqual([{ title: "Release" }]);
  });

  it.each([
    ["a title over 256", { embed_title: "a".repeat(257) }],
    ["a text over 4096", { embed_text: "a".repeat(4097) }],
  ])("refuses %s, as the documented limit does", async (_name, settings) => {
    sim.reset();
    expect(await send("hello", settings)).toMatchObject({ ok: false, effect: "none", providerCode: "50035" });
    expect(sim.stored()).toEqual([]);
  });
});

// The simulator parses the multipart body the way the reference documents it, so a body Discord would refuse fails here.
describe("a send with files against the simulator", () => {
  it("delivers each file under its position with its alt text, and one message", async () => {
    sim.reset();
    const { context } = recorder(sim);
    const media = {
      items: [{ mime: "image/png", size: 4, altText: "a cat" }],
      read: async () => ({ bytes: new Uint8Array([1, 2, 3, 4]), altText: "a cat" }),
    };
    const answer = await adapter.commit(
      { ...context, media },
      { idempotencyKey: "files-1", text: "hello", account: accountOf(sim.urlFor()), mediaIds: ["file-0"] },
    );
    expect(answer).toMatchObject({ ok: true, effect: "confirmed" });
    expect(sim.stored().map((message) => message.text)).toEqual(["hello"]);
    expect(sim.files()).toEqual([
      { filename: "file-0.png", bytes: Buffer.from([1, 2, 3, 4]), description: "a cat" },
    ]);
  });
});
