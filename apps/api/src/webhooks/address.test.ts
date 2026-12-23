import { afterEach, describe, expect, it, vi } from "vitest";
import { checkWebhookAddress, type WebhookEgress } from "./address.js";

const egressWith = (lookup: WebhookEgress["lookup"]): WebhookEgress => ({
  lookup,
  fetch: async ({ url }) => ({ status: 200, headers: {}, body: new Uint8Array(), url }),
});
const unresolved = { ok: true, url: "https://slow.example.test/in", resolved: false };

afterEach(() => vi.useRealTimers());

describe("the length limit", () => {
  // Characters outside ASCII are stored percent-encoded, so the stored form is longer than what was typed.
  it("refuses an address whose stored form is over 2048 characters", async () => {
    const typed = `https://slow.example.test/${"é".repeat(400)}`;
    const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];
    expect(typed.length).toBeLessThan(2048);
    expect(new URL(typed).href.length).toBeGreaterThan(2048);
    expect(await checkWebhookAddress(typed, egressWith(lookup))).toEqual({ ok: false });
  });
});

describe("a name the resolver cannot answer now", () => {
  it("is saved as unresolved after 3 seconds without an answer", async () => {
    vi.useFakeTimers();
    const checked = checkWebhookAddress(
      "https://slow.example.test/in",
      egressWith(() => new Promise(() => undefined)),
    );
    let answered: unknown;
    void checked.then((value) => {
      answered = value;
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(answered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answered).toEqual(unresolved);
  });

  it("is saved as unresolved when the resolver asks to try again", async () => {
    const lookup = async () => {
      throw Object.assign(new Error("try again"), { code: "EAI_AGAIN" });
    };
    expect(await checkWebhookAddress("https://slow.example.test/in", egressWith(lookup))).toEqual(unresolved);
  });
});
