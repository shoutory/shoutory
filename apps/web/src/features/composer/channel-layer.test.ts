import { describe, expect, it } from "vitest";
import { fromDraft, textOf, toDraft, withChannels } from "./composer-data";

const SIGNED = "0190a000-0000-7000-8000-0000000000d1";
const PLAIN = "0190a000-0000-7000-8000-0000000000d2";
const layerOf = (id: string) => (id === SIGNED ? { signature: "- Acme" } : undefined);

const draft = (...texts: (readonly [string, string])[]) => ({
  variants: texts.map(([channel_id, text]) => ({
    channel_id,
    locale: null,
    post_type: "text" as const,
    text,
    parts: [],
    settings: {},
    media: [],
  })),
});
const read = (...texts: (readonly [string, string])[]) => fromDraft(draft(...texts), layerOf);
const shown = (doc: ReturnType<typeof fromDraft>) => ({
  base: doc.base,
  texts: doc.variants.map((variant) => textOf(doc, variant)),
  own: doc.variants.map((variant) => variant.override !== null),
  layered: doc.variants.map((variant) => variant.layer !== undefined),
});

describe("a channel's layer on a draft that is read", () => {
  it("shares one text between a signed channel and a plain one", () => {
    expect(shown(read([PLAIN, "Hello"], [SIGNED, "Hello\n\n- Acme"]))).toEqual({
      base: "Hello",
      texts: ["Hello", "Hello\n\n- Acme"],
      own: [false, false],
      layered: [false, true],
    });
  });

  it.each<[string, string]>([
    ["saved before the channel had a signature", "Hello"],
    ["signed with a signature that has changed since", "Hello\n\n- Old name"],
  ])("leaves a text %s as it was", (_name, text) => {
    const doc = read([SIGNED, text]);
    expect(toDraft(doc).variants[0]?.text).toBe(text);
    expect(doc.variants[0]?.layer).toBeUndefined();
  });

  it("makes a changed signature's text the channel's own beside a channel that shares", () => {
    expect(shown(read([PLAIN, "Hello"], [SIGNED, "Hello\n\n- Old name"]))).toMatchObject({
      base: "Hello",
      own: [false, true],
      layered: [false, false],
    });
  });

  it("is on for a channel added to the post", () => {
    const doc = withChannels({ ...read(), base: "Hello" }, [SIGNED, PLAIN], layerOf);
    expect(shown(doc).texts).toEqual(["Hello\n\n- Acme", "Hello"]);
  });
});
